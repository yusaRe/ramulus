// Dedicated presentation for Pi `codemode`, MCP Router `run_code`, and nested-call tool rows.
// Renders a scannable single-line digest with live nested-call peek, expanding into a concentric
// warm card with nested call timeline, inline diffs, syntax-highlighted JS, and parsed output.

import type { NestedToolCall } from "@ramulus/core";
import { Fragment, memo, type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { ActivityLabel } from "../ui/ActivityLabel.tsx";
import { Collapsible } from "../ui/Collapsible.tsx";
import { useHoverCard } from "../ui/HoverCard.tsx";
import { ToolCallHoverPeek } from "./HoverPeeks.tsx";
import { formatCompactDuration } from "./labels.ts";
import {
  codemodeOutputHeader,
  compactNestedToolName,
  extractCodemodeInput,
  extractScriptSummary,
  formatNestedCost,
  formatNestedDuration,
  formatWallTimeSec,
  parseCodemodeOutput,
  summarizeNestedCallsForHeader,
} from "./model/codemode.ts";
import { diffCounts, type ToolCallItem } from "./model/entries.ts";
import { resolveToolPathTarget } from "./model/file-navigation.ts";
import { hasAnsiCodes, parseAnsiSegments } from "./rich/ansi.ts";
import { formatImageBytes } from "./rich/image-format.ts";
import type { ThreadActions } from "./Thread.tsx";
import { ThreadIcon } from "./ThreadIcons.tsx";
import { ToolOutputButton } from "./ToolOutputButton.tsx";
import { useNow } from "./use-now.ts";

const SCRIPT_PREVIEW_LINES = 8;
const CALLS_PREVIEW_LIMIT = 6;
const LIVE_PEEK_LIMIT = 3;

function LiveClock({ since }: { since: number }) {
  const now = useNow(true, 1000);
  const secs = Math.max(0, Math.floor((now - since) / 1000));
  return <span className="tm run">{formatCompactDuration(secs)}</span>;
}

function MiniCopyButton({ text, label, onCopy }: { text: string; label: string; onCopy: (t: string) => void }) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (timerRef.current !== null) clearTimeout(timerRef.current);
    },
    [],
  );
  return (
    <button
      type="button"
      className="ibtn xs copy-btn cm-copy-btn"
      data-copied={copied ? "true" : undefined}
      data-tip={label}
      aria-label={label}
      onClick={(e) => {
        e.stopPropagation();
        onCopy(text);
        setCopied(true);
        if (timerRef.current !== null) clearTimeout(timerRef.current);
        timerRef.current = setTimeout(() => {
          timerRef.current = null;
          setCopied(false);
        }, 1500);
      }}
    >
      <span className="copy-ic is-copy" aria-hidden="true">
        <Icon name="copy" cls="xs" />
      </span>
      <span className="copy-ic is-check" aria-hidden="true">
        <Icon name="check" cls="xs" />
      </span>
    </button>
  );
}

function HighlightedScript({ code, lang = "javascript" }: { code: string; lang?: string }) {
  const [highlighted, setHighlighted] = useState<{ code: string; html: string } | null>(null);
  useEffect(() => {
    let alive = true;
    void import("./preview/source-highlight.ts")
      .then((m) => (alive ? m.highlightCodeToHtml(code, lang) : null))
      .then((html) => {
        if (alive && html) setHighlighted({ code, html });
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [code, lang]);
  if (highlighted?.code === code) {
    return (
      // biome-ignore lint/security/noDangerouslySetInnerHtml: Lezer highlightCodeToHtml escapes all HTML entities
      <pre className="cm-code-pre" dangerouslySetInnerHTML={{ __html: highlighted.html }} />
    );
  }
  return <pre className="cm-code-pre">{code}</pre>;
}

function AnsiBlock({ text, cls = "cm-out-pre" }: { text: string; cls?: string }) {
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
  if (!segments) return <div className={cls}>{text}</div>;
  return (
    <div className={cls}>
      {segments.map((seg) =>
        seg.cls ? (
          <span key={seg.key} className={seg.cls}>
            {seg.text}
          </span>
        ) : (
          <Fragment key={seg.key}>{seg.text}</Fragment>
        ),
      )}
    </div>
  );
}

function NestedCallStatusMark({ status }: { status: NestedToolCall["status"] }) {
  switch (status) {
    case "running":
      return <span className="cm-st is-running" aria-hidden="true" />;
    case "completed":
      return (
        <span className="cm-st is-ok" aria-hidden="true">
          <Icon name="check" cls="xs" />
        </span>
      );
    case "failed":
      return (
        <span className="cm-st is-err" aria-hidden="true">
          <Icon name="x" cls="xs" />
        </span>
      );
    case "cancelled":
      return (
        <span className="cm-st is-cancelled" aria-hidden="true">
          <Icon name="stop" cls="xs" />
        </span>
      );
  }
}

export interface CodemodeRowProps {
  background?: ReactNode;
  item: ToolCallItem;
  actions: ThreadActions;
  live: boolean;
  open: boolean;
  onToggle: () => void;
  fresh?: boolean | undefined;
  findState?: "active" | "match" | undefined;
  renderedOutput: string;
  showLoadMore: boolean;
  loadingOutput: boolean;
  loadOutError: string | null;
  onLoadMore: () => void;
  detailPending?: boolean | undefined;
  detailError?: string | null | undefined;
  onRetryDetail?: (() => void) | undefined;
  renderDiffs?: (() => ReactNode) | undefined;
  renderImages?: (() => ReactNode) | undefined;
}

export const CodemodeRow = memo(function CodemodeRow({
  background,
  item,
  actions,
  live,
  open,
  onToggle,
  fresh,
  findState,
  renderedOutput,
  showLoadMore,
  loadingOutput,
  loadOutError,
  onLoadMore,
  detailPending,
  detailError,
  onRetryDetail,
  renderDiffs,
  renderImages,
}: CodemodeRowProps) {
  const t = useT();
  const running = item.status === "running";
  const failed = item.status === "failed";
  const nestedCalls = item.nestedCalls ?? [];
  const [callsExpanded, setCallsExpanded] = useState(false);
  const [scriptExpanded, setScriptExpanded] = useState(false);

  const parsedInput = useMemo(() => extractCodemodeInput(item.input), [item.input]);
  const wallTimeSec = running || failed ? null : codemodeOutputHeader(renderedOutput).wallTimeSec;
  const callsSummary = useMemo(
    () => (nestedCalls.length > 0 ? summarizeNestedCallsForHeader(nestedCalls, running) : null),
    [nestedCalls, running],
  );
  const scriptPreview = useMemo(
    () => (callsSummary ? null : extractScriptSummary(parsedInput.code)),
    [callsSummary, parsedInput.code],
  );

  const diffTotals = useMemo(() => {
    if (!item.diffs.length) return null;
    let add = 0;
    let del = 0;
    for (const d of item.diffs) {
      const c = diffCounts(d);
      add += c.add;
      del += c.del;
    }
    return add > 0 || del > 0 ? { add, del } : null;
  }, [item.diffs]);

  const livePeekCalls = useMemo(() => {
    if (!running || !live || open || nestedCalls.length === 0) return [];
    const active = nestedCalls.filter((c) => c.status === "running");
    if (active.length > 0) return active.slice(-LIVE_PEEK_LIMIT);
    return nestedCalls.slice(-LIVE_PEEK_LIMIT);
  }, [live, nestedCalls, open, running]);

  const lastPeekRef = useRef(livePeekCalls);
  if (livePeekCalls.length > 0) lastPeekRef.current = livePeekCalls;
  const shownPeek = livePeekCalls.length > 0 ? livePeekCalls : lastPeekRef.current;

  const visibleCalls =
    callsExpanded || nestedCalls.length <= CALLS_PREVIEW_LIMIT
      ? nestedCalls
      : nestedCalls.slice(0, CALLS_PREVIEW_LIMIT);
  const pricedCallCount = useMemo(
    () => nestedCalls.filter((c) => typeof c.costUsd === "number" && c.costUsd > 0).length,
    [nestedCalls],
  );

  const durationSecs =
    !running && item.completedAt && item.completedAt > item.createdAt
      ? Math.max(0, Math.round((item.completedAt - item.createdAt) / 1000))
      : null;

  const timingLabel = useMemo(() => {
    if (failed) return t("tool.failed");
    if (wallTimeSec !== null) return formatWallTimeSec(wallTimeSec);
    if (durationSecs !== null && durationSecs >= 1) return formatCompactDuration(durationSecs);
    return "";
  }, [durationSecs, failed, wallTimeSec, t]);

  const hasDetailContent = Boolean(
    item.detailOmitted ||
      nestedCalls.length > 0 ||
      item.diffs.length > 0 ||
      parsedInput.code ||
      parsedInput.extraJson ||
      showLoadMore ||
      hasStandaloneOutput(renderedOutput),
  );

  const primarySummary = callsSummary?.primary ?? scriptPreview ?? item.title;
  const secondarySummary = callsSummary?.secondary ?? null;
  const fullTooltip = secondarySummary ? `${primarySummary} · ${secondarySummary}` : primarySummary;
  const { triggerProps: cmHoverProps } = useHoverCard({
    key: `codemode-peek:${item.id}`,
    disabled: open,
    side: "auto",
    size: "wide",
    ariaLabel: fullTooltip,
    render: (ctx) => (
      <ToolCallHoverPeek
        item={item}
        actions={actions}
        onExpandInline={hasDetailContent ? onToggle : undefined}
        ctx={ctx}
      />
    ),
  });

  const openPathChip = (rawPath: string, line?: number | null, external?: boolean) => {
    const target = resolveToolPathTarget(rawPath, external, actions.agent.workspaceId, actions.workspaces);
    if (!target) return;
    if (target.crossWorkspace) {
      actions.openFile(target.path, line ?? undefined, { workspaceId: target.workspaceId });
    } else {
      actions.openFile(target.path, line ?? undefined);
    }
  };

  return (
    <div
      className="tool-wrap cm-wrap"
      data-status={item.status}
      data-codemode="true"
      data-find-entry={item.id}
      data-find-hit={findState}
      data-fresh={fresh ? "true" : undefined}
    >
      <button
        type="button"
        className="tool cm-row"
        aria-expanded={hasDetailContent ? open : undefined}
        data-status={running ? "running" : failed ? "failed" : undefined}
        onClick={hasDetailContent ? onToggle : undefined}
        {...cmHoverProps}
      >
        <span className="tool-ico" data-running={running ? "true" : undefined}>
          <ThreadIcon kind="code" live={running} failed={failed} />
        </span>
        <span className="v">
          <ActivityLabel active={running && live}>{t("tool.codemode.label")}</ActivityLabel>
        </span>
        <span className="tg cm-summary" title={open ? fullTooltip : undefined}>
          <span className="cm-summary-primary">{primarySummary}</span>
          {secondarySummary ? <span className="cm-summary-arg">{secondarySummary}</span> : null}
        </span>
        {callsSummary && callsSummary.totalCount > 1 ? (
          <span className={`cm-count-pill num${running && callsSummary.runningCount > 0 ? " is-run" : ""}`}>
            {running && callsSummary.runningCount > 0
              ? t("tool.codemode.runningCalls", { n: callsSummary.runningCount })
              : t("tool.codemode.calls", { n: callsSummary.totalCount })}
          </span>
        ) : null}
        {diffTotals && !running ? (
          <span className="diffn cm-head-diff">
            {diffTotals.add > 0 ? <span className="p">+{diffTotals.add}</span> : null}
            {diffTotals.del > 0 ? <span className="m">−{diffTotals.del}</span> : null}
          </span>
        ) : null}
        {background}
        {running ? (
          <LiveClock since={item.createdAt} />
        ) : timingLabel ? (
          <span className={`tm num${failed ? " bad" : ""}`}>{timingLabel}</span>
        ) : null}
        {hasDetailContent ? <Icon name="chev" cls="chv xs" /> : null}
      </button>

      <Collapsible open={livePeekCalls.length > 0} className="tail-collapse">
        {shownPeek.length > 0 ? (
          <div className="cm-live-peek" aria-live="off">
            {shownPeek.map((call) => {
              const dur = formatNestedDuration(call.durationMs);
              return (
                <div key={call.id} className="cm-peek-row" data-status={call.status}>
                  <NestedCallStatusMark status={call.status} />
                  <span className="cm-peek-name mono">{compactNestedToolName(call.name)}</span>
                  {call.summary ? <span className="cm-peek-arg ell mono">{call.summary}</span> : null}
                  {dur ? <span className="cm-peek-dur num mono">{dur}</span> : null}
                </div>
              );
            })}
          </div>
        ) : null}
      </Collapsible>

      {renderImages ? renderImages() : null}

      {hasDetailContent ? (
        <Collapsible open={open} className="tool-out-collapse">
          <div className="cm-card">
            {nestedCalls.length > 0 ? (
              <div className="cm-sec cm-calls-sec">
                <ul className="cm-calls">
                  {visibleCalls.map((call) => {
                    const dur = formatNestedDuration(call.durationMs);
                    const cost =
                      typeof call.costUsd === "number" && call.costUsd > 0 ? formatNestedCost(call.costUsd) : null;
                    const primaryLoc = call.locations?.[0] ?? null;
                    const resolvedTarget = primaryLoc
                      ? resolveToolPathTarget(
                          primaryLoc.path,
                          primaryLoc.external,
                          actions.agent.workspaceId,
                          actions.workspaces,
                        )
                      : null;
                    return (
                      <li key={call.id} className="cm-call-item" data-status={call.status}>
                        <div className="cm-call-line">
                          <NestedCallStatusMark status={call.status} />
                          <span className="cm-call-ico" aria-hidden="true">
                            <ThreadIcon
                              kind={call.toolKind ?? "other"}
                              live={call.status === "running"}
                              failed={call.status === "failed"}
                            />
                          </span>
                          <span className="cm-call-name mono">{compactNestedToolName(call.name)}</span>
                          {call.summary ? (
                            resolvedTarget && primaryLoc ? (
                              <button
                                type="button"
                                className="cm-call-arg cm-call-link ell mono"
                                title={primaryLoc.path}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  openPathChip(primaryLoc.path, primaryLoc.line, primaryLoc.external);
                                }}
                              >
                                {call.summary}
                              </button>
                            ) : (
                              <span className="cm-call-arg ell mono" title={call.summary}>
                                {call.summary}
                              </span>
                            )
                          ) : null}
                          <span className="cm-call-meta num mono">
                            {call.status === "cancelled" ? (
                              <span className="cm-call-cancelled">{t("tool.codemode.cancelled")}</span>
                            ) : null}
                            {dur ? <span>{dur}</span> : null}
                            {cost ? <span className="cm-call-cost">{cost}</span> : null}
                          </span>
                        </div>
                        {call.error ? <div className="cm-call-err mono">{call.error}</div> : null}
                      </li>
                    );
                  })}
                </ul>
                {nestedCalls.length > CALLS_PREVIEW_LIMIT ||
                (pricedCallCount > 1 && callsSummary && callsSummary.modelCostUsd > 0) ? (
                  <div className="cm-calls-foot">
                    {nestedCalls.length > CALLS_PREVIEW_LIMIT ? (
                      <button type="button" className="cm-pill-btn" onClick={() => setCallsExpanded((v) => !v)}>
                        {callsExpanded
                          ? t("tool.codemode.showFewerCalls")
                          : t("tool.codemode.showAllCalls", { n: nestedCalls.length })}
                      </button>
                    ) : (
                      <span />
                    )}
                    {pricedCallCount > 1 && callsSummary && callsSummary.modelCostUsd > 0 ? (
                      <span className="cm-model-cost num">
                        {t("tool.codemode.modelCost", { cost: formatNestedCost(callsSummary.modelCostUsd) })}
                      </span>
                    ) : null}
                  </div>
                ) : null}
              </div>
            ) : null}

            {item.diffs.length > 0 && !running && renderDiffs ? (
              <div className="cm-sec cm-diffs-sec">{renderDiffs()}</div>
            ) : null}

            {parsedInput.code ? (
              <CodemodeScript
                code={parsedInput.code}
                expanded={scriptExpanded}
                onToggle={() => setScriptExpanded((v) => !v)}
              >
                {parsedInput.options?.timeoutMs ? (
                  <span className="cm-meta-pill num mono">{formatNestedDuration(parsedInput.options.timeoutMs)}</span>
                ) : null}
                {parsedInput.options?.maxOutputTokens ? (
                  <span className="cm-meta-pill num mono">
                    {parsedInput.options.maxOutputTokens >= 1000
                      ? `${Math.round(parsedInput.options.maxOutputTokens / 1000)}k tok`
                      : `${parsedInput.options.maxOutputTokens} tok`}
                  </span>
                ) : null}
                {parsedInput.saveAs ? (
                  <span className="cm-meta-pill mono">{t("tool.codemode.savedAs", { name: parsedInput.saveAs })}</span>
                ) : null}
                <span className="sp" />
                <MiniCopyButton text={parsedInput.code} label={t("tool.codemode.copyScript")} onCopy={actions.copy} />
              </CodemodeScript>
            ) : null}

            {parsedInput.extraJson ? (
              <div className="cm-sec">
                <HighlightedScript code={parsedInput.extraJson} lang="json" />
              </div>
            ) : null}

            <CodemodeOutput text={renderedOutput} copy={actions.copy} openPathChip={openPathChip} />

            {detailPending || detailError ? (
              <div className="tool-out-more cm-load-more" role={detailError ? "alert" : "status"}>
                {detailError ? (
                  <span className="inline-err">
                    <Icon name="info" cls="xs" />
                    <span>{t("thread.loadOutputFailed", { message: detailError })}</span>
                  </span>
                ) : null}
                <ToolOutputButton pending={detailPending} onClick={onRetryDetail}>
                  {t("common.retry")}
                </ToolOutputButton>
              </div>
            ) : null}

            {showLoadMore ? (
              <div className="tool-out-more cm-load-more">
                {loadOutError ? (
                  <span className="inline-err">
                    <Icon name="info" cls="xs" />
                    <span>{t("thread.loadOutputFailed", { message: loadOutError })}</span>
                  </span>
                ) : null}
                <ToolOutputButton pending={loadingOutput} onClick={onLoadMore}>
                  {loadOutError
                    ? t("common.retry")
                    : t("thread.loadMoreOutput", {
                        bytes: formatImageBytes(item.outputTotalBytes ?? item.output.length),
                      })}
                </ToolOutputButton>
              </div>
            ) : null}
          </div>
        </Collapsible>
      ) : null}
    </div>
  );
});

// Keep the fold choice on the row, but only prepare the script inside the disclosure.
function CodemodeScript({
  code,
  expanded,
  onToggle,
  children,
}: {
  code: string;
  expanded: boolean;
  onToggle: () => void;
  children: ReactNode;
}) {
  const t = useT();
  const { count, preview } = useMemo(() => {
    const lines = code.split("\n");
    return { count: lines.length, preview: lines.slice(0, SCRIPT_PREVIEW_LINES).join("\n") };
  }, [code]);
  return (
    <div className="cm-sec cm-script-sec">
      <div className="cm-sec-head">
        <span className="cm-sec-title">{t("tool.codemode.script")}</span>
        <span className="cm-sec-sub num">{t("tool.codemode.lines", { n: count })}</span>
        {children}
      </div>
      <div className="cm-code-wrap">
        <HighlightedScript code={expanded ? code : preview} lang="javascript" />
        {count > SCRIPT_PREVIEW_LINES ? (
          <div className="cm-code-foot">
            <button type="button" className="cm-pill-btn" onClick={onToggle}>
              {expanded ? t("tool.codemode.showFewerLines") : t("tool.codemode.showAllLines", { n: count })}
            </button>
          </div>
        ) : null}
      </div>
    </div>
  );
}

// Output-only calls have no script or nested steps to expand. Preserve the
// old distinction between an empty protocol envelope and a real detail.
function hasStandaloneOutput(text: string) {
  if (!text) return false;
  const body = text.slice(codemodeOutputHeader(text).offset).trimStart();
  if (!body) return false;
  if (!body.startsWith("<console_output>") && !body.startsWith("Script error:") && !body.startsWith("[Full output:"))
    return true;
  const out = parseCodemodeOutput(text);
  return Boolean(
    out.mainOutput || out.consoleOutput || out.scriptError || out.fullOutputPath || out.savedImages.length,
  );
}

// Mount inside Collapsible so the closing transition retains its content
// and folded rows never parse or hold the console, error and artifact blocks.
function CodemodeOutput({
  text,
  copy,
  openPathChip,
}: {
  text: string;
  copy: ThreadActions["copy"];
  openPathChip: (path: string, line?: number | null, external?: boolean) => void;
}) {
  const t = useT();
  const parsedOutput = useMemo(() => parseCodemodeOutput(text), [text]);
  return (
    <>
      {parsedOutput.scriptError ? (
        <div className="cm-sec cm-error-sec" role="alert">
          <div className="cm-sec-head">
            <span className="cm-sec-title is-err">{t("tool.codemode.error")}</span>
          </div>
          <AnsiBlock text={parsedOutput.scriptError} cls="cm-out-pre is-err" />
        </div>
      ) : null}

      {parsedOutput.mainOutput ? (
        <div className="cm-sec cm-out-sec">
          <div className="cm-sec-head">
            <span className="cm-sec-title">{t("tool.codemode.output")}</span>
            <span className="sp" />
            <MiniCopyButton text={parsedOutput.mainOutput} label={t("tool.codemode.copyOutput")} onCopy={copy} />
          </div>
          <AnsiBlock text={parsedOutput.mainOutput} />
        </div>
      ) : null}

      {parsedOutput.consoleOutput ? (
        <div className="cm-sec cm-console-sec">
          <div className="cm-sec-head">
            <span className="cm-sec-title">{t("tool.codemode.console")}</span>
          </div>
          <AnsiBlock text={parsedOutput.consoleOutput} />
        </div>
      ) : null}

      {parsedOutput.fullOutputPath || parsedOutput.savedImages.length > 0 ? (
        <div className="cm-sec cm-artifacts-sec">
          {(() => {
            const fullPath = parsedOutput.fullOutputPath;
            if (!fullPath) return null;
            return (
              <button
                type="button"
                className="inline-material is-file"
                title={fullPath}
                onClick={() => openPathChip(fullPath, null, true)}
              >
                <Icon name="file" />
                <span>{t("tool.codemode.fullOutput")}</span>
                <span className="mono ell">{fullPath.split("/").at(-1)}</span>
              </button>
            );
          })()}
          {parsedOutput.savedImages.map((img) => (
            <button
              key={img.path}
              type="button"
              className="inline-material is-file"
              title={`${img.path} (${img.meta})`}
              onClick={() => openPathChip(img.path, null, true)}
            >
              <Icon name="camera" />
              <span className="mono ell">{img.path.split("/").at(-1)}</span>
            </button>
          ))}
        </div>
      ) : null}
    </>
  );
}
