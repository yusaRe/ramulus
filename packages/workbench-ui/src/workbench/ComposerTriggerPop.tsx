// Unified Tier-4 frosted glass trigger popover for `@` (files / agents / worktrees),
// `/` (Host actions / linked UI controls / native Agent commands / skills),
// and `#` (staged / unstaged Git diffs). Shared by Composer and DesignChatPane.

import type { ExecutorInfo } from "@ramulus/core";
import type { RefObject } from "react";
import { useT } from "../i18n.tsx";
import { AgentMark, ExecMark, FileIcon, Icon } from "../icons.tsx";
import { SurfacePending } from "../ui/SurfacePending.tsx";
import type { ComposerTrigger, TriggerKind } from "./ComposerEditor.tsx";
import { InlineTokenIcon } from "./inline-token-icons.tsx";
import { attentionKey, stateKey } from "./labels.ts";
import { buildHighlightSpans, type TriggerCandidate, type TriggerSection } from "./use-composer-triggers.ts";

export interface ComposerTriggerPopProps {
  popRef: RefObject<HTMLDivElement | null>;
  trigger: ComposerTrigger & { sel: number };
  sections: TriggerSection[];
  flat: TriggerCandidate[];
  totalAvailable: number;
  /** Which trigger symbol tabs to display in the header (defaults to `["@", "/", "#"]`). */
  tabs?: readonly TriggerKind[] | undefined;
  /** Optional accessible heading override for the listbox. */
  headingLabel?: string | undefined;
  exec?: ExecutorInfo | undefined;
  branchName?: string | null | undefined;
  filesLoaded: boolean;
  fileSearchLive?: boolean;
  fileSearchError?: string | null;
  onRetryFiles?: () => void;
  slashSyncing?: boolean;
  slashProbeError?: string | null;
  onRefreshSlash?: () => void;
  onOpenLibrary?: () => void;
  virtualKb?: boolean;
  onSelect: (cand: TriggerCandidate) => void;
  onHoverIndex: (index: number) => void;
  onSwitchTrigger: (kind: TriggerKind) => void;
  onInteractStart: () => void;
  onInteractEnd: () => void;
  onScrollKeepFocus: () => void;
}

function HighlightText({ text, query }: { text: string; query: string }) {
  const spans = buildHighlightSpans(text, query);
  let offset = 0;
  return (
    <>
      {spans.map((s) => {
        const key = `${offset}:${s.match ? "m" : "t"}:${s.text}`;
        offset += s.text.length;
        return s.match ? (
          <mark key={key} className="tp-hl">
            {s.text}
          </mark>
        ) : (
          <span key={key}>{s.text}</span>
        );
      })}
    </>
  );
}

const TRIGGER_TABS: readonly TriggerKind[] = ["@", "/", "#"];

export function ComposerTriggerPop({
  popRef,
  trigger,
  sections,
  flat,
  totalAvailable,
  tabs = TRIGGER_TABS,
  headingLabel,
  exec,
  branchName,
  filesLoaded,
  fileSearchLive = true,
  fileSearchError,
  onRetryFiles,
  slashSyncing = false,
  slashProbeError,
  onRefreshSlash,
  onOpenLibrary,
  virtualKb = false,
  onSelect,
  onHoverIndex,
  onSwitchTrigger,
  onInteractStart,
  onInteractEnd,
  onScrollKeepFocus,
}: ComposerTriggerPopProps) {
  const t = useT();
  const safeSel = flat.length ? Math.min(trigger.sel, flat.length - 1) : 0;
  const activeCand = flat[safeSel] ?? null;
  const showFileStatus = trigger.kind === "@" && (Boolean(fileSearchError) || !filesLoaded);

  const heading =
    headingLabel ??
    (trigger.kind === "/"
      ? t("composer.trigger.tab.slash")
      : trigger.kind === "#"
        ? t("composer.trigger.changes")
        : t("composer.mentionBtnTip"));

  const tabLabel = (k: TriggerKind) =>
    k === "@"
      ? t("composer.trigger.tab.at")
      : k === "/"
        ? t("composer.trigger.tab.slash")
        : t("composer.trigger.tab.hash");

  let optIdx = 0;

  return (
    <div
      ref={popRef}
      className="pop mention-pop trigger-pop"
      data-trigger-kind={trigger.kind}
      role="listbox"
      aria-label={heading}
      onPointerDown={() => onInteractStart()}
      onPointerUp={() => onInteractEnd()}
      onPointerCancel={() => onInteractEnd()}
    >
      {/* Unified header with clickable @ / # switcher and live executor/branch context */}
      <div className="tp-head">
        <div className="tp-tabs" role="tablist" aria-label={t("composer.trigger.switch")}>
          {tabs.map((k) => {
            const active = trigger.kind === k;
            return (
              <button
                key={k}
                type="button"
                role="tab"
                aria-selected={active}
                className={`tp-tab${active ? " is-active" : ""}`}
                onPointerDown={(e) => {
                  if (e.pointerType === "mouse") e.preventDefault();
                }}
                onClick={() => {
                  onInteractEnd();
                  if (!active) onSwitchTrigger(k);
                }}
              >
                <span className="tp-tab-sym" aria-hidden="true">
                  {k}
                </span>
                <span className="tp-tab-lbl">{tabLabel(k)}</span>
              </button>
            );
          })}
        </div>

        <div className="tp-ctx">
          {trigger.kind === "/" ? (
            <>
              {exec ? <ExecMark executor={exec.id} /> : null}
              <span className="tp-ctx-name ell">{exec?.name ?? t("composer.trigger.tab.slash")}</span>
              {slashSyncing ? (
                <span className="spin tp-spin" role="status" aria-label={t("composer.trigger.syncing")} />
              ) : (
                <span className="tp-ctx-count num">{totalAvailable}</span>
              )}
              {slashProbeError && onRefreshSlash ? (
                <button
                  type="button"
                  className="ibtn xs tp-refresh"
                  data-tip={slashProbeError}
                  aria-label={t("common.retry")}
                  onPointerDown={(e) => {
                    if (e.pointerType === "mouse") e.preventDefault();
                  }}
                  onClick={() => {
                    onInteractEnd();
                    onRefreshSlash();
                  }}
                >
                  <Icon name="reload" cls="xs" />
                </button>
              ) : null}
            </>
          ) : trigger.kind === "#" ? (
            <>
              <Icon name="branch" cls="xs" />
              {branchName ? <span className="tp-ctx-name ell">{branchName}</span> : null}
              <span className="tp-ctx-count num">{totalAvailable}</span>
            </>
          ) : (
            <>
              {!filesLoaded ? <span className="spin tp-spin" /> : null}
              <span className="tp-ctx-count num">{totalAvailable}</span>
            </>
          )}
        </div>
      </div>

      {/* Scrollable candidate list */}
      <div className="tp-body" onScroll={() => onScrollKeepFocus()}>
        {showFileStatus ? (
          <div className="mention-group tp-section">
            <div className="mgroup tp-group">{t("composer.trigger.files")}</div>
            {fileSearchError ? (
              <div className="empty-note">
                {t("palette.fileFailed", { message: fileSearchError })}{" "}
                {onRetryFiles ? (
                  <button
                    type="button"
                    className="link-btn"
                    disabled={!fileSearchLive}
                    onClick={() => {
                      onInteractEnd();
                      onRetryFiles();
                    }}
                  >
                    {t("common.retry")}
                  </button>
                ) : null}
              </div>
            ) : (
              <div className="empty-note">
                {fileSearchLive ? (
                  <SurfacePending variant="inline" labelKey="palette.loadingFiles" />
                ) : (
                  t("conn.reconnecting")
                )}
              </div>
            )}
          </div>
        ) : null}

        {!flat.length && (trigger.kind !== "@" || filesLoaded) ? (
          <div className="empty-note tp-empty">
            <span>
              {trigger.kind === "#" && totalAvailable === 0
                ? t("composer.trigger.noChanges")
                : trigger.kind === "/" && totalAvailable === 0
                  ? t("composer.trigger.noCommands")
                  : t("composer.trigger.none")}
            </span>
            {trigger.kind === "/" && totalAvailable === 0 && onOpenLibrary ? (
              <button
                type="button"
                className="btn xs ghost"
                onPointerDown={(e) => {
                  if (e.pointerType === "mouse") e.preventDefault();
                }}
                onClick={() => {
                  onInteractEnd();
                  onOpenLibrary();
                }}
              >
                <Icon name="spark" cls="xs" />
                <span>{t("composer.trigger.openLibrary")}</span>
              </button>
            ) : null}
          </div>
        ) : null}

        {sections.map((section) => (
          <div key={section.id} className="mention-group tp-section">
            <div className="mgroup tp-group">{section.label}</div>
            {section.items.map((cand) => {
              const i = optIdx++;
              const selected = i === safeSel;
              const isDiff = trigger.kind === "#";
              const hasDiffStats = isDiff && ((cand.additions ?? 0) > 0 || (cand.deletions ?? 0) > 0);
              const useTokenIcon = cand.tone === "skill" || cand.tone === "worktree";
              return (
                <button
                  key={cand.key}
                  type="button"
                  className={`mi mention-row tp-item${cand.disabledReason ? " is-disabled" : ""}`}
                  role="option"
                  aria-selected={selected}
                  aria-disabled={cand.disabledReason ? true : undefined}
                  onPointerDown={(e) => {
                    if (e.pointerType === "mouse") e.preventDefault();
                  }}
                  onMouseMove={() => {
                    if (i !== safeSel) onHoverIndex(i);
                  }}
                  onClick={() => {
                    onInteractEnd();
                    onSelect(cand);
                  }}
                >
                  {cand.kind === "file" && cand.tone === "file" && !isDiff ? (
                    <span className="mention-ic fmark tp-ico is-file">
                      <FileIcon name={cand.label} />
                    </span>
                  ) : isDiff ? (
                    <span className="mention-ic tp-ico is-git" data-status={cand.gitStatus ?? "M"}>
                      {cand.gitStatus ?? "M"}
                    </span>
                  ) : cand.kind === "agent" && cand.agent ? (
                    <span className="mention-ic tp-ico is-agent">
                      <AgentMark
                        agent={cand.agent}
                        label={cand.sub || cand.label}
                        stateLabel={
                          cand.agent.attention ? t(attentionKey(cand.agent.attention)) : t(stateKey(cand.agent.state))
                        }
                      />
                    </span>
                  ) : (
                    <span className={`mention-ic tp-ico is-${cand.tone}`}>
                      {useTokenIcon ? (
                        <InlineTokenIcon
                          kind={cand.tone === "skill" ? "skill" : "worktree"}
                          className="im-svg tp-tok-svg"
                        />
                      ) : (
                        <Icon name={cand.icon} cls="sm" />
                      )}
                    </span>
                  )}

                  <span className="mention-main tp-main">
                    <span className="tp-line1">
                      <span className="mention-label tp-name">
                        <HighlightText text={cand.label} query={trigger.query} />
                      </span>
                      {cand.argumentHint ? <span className="tp-arg">{cand.argumentHint}</span> : null}
                      {cand.matchedAlias ? <span className="tp-alias">= {cand.matchedAlias}</span> : null}
                    </span>
                    {cand.disabledReason ? (
                      <span className="mention-sub tp-sub tp-warn">{cand.disabledReason}</span>
                    ) : cand.sub ? (
                      <span className="mention-sub tp-sub">{cand.sub}</span>
                    ) : null}
                  </span>

                  <span className="tp-trail">
                    {hasDiffStats ? (
                      <span className="tp-diff num">
                        {(cand.additions ?? 0) > 0 ? <span className="tp-diff-add">+{cand.additions}</span> : null}
                        {(cand.deletions ?? 0) > 0 ? <span className="tp-diff-del">−{cand.deletions}</span> : null}
                      </span>
                    ) : cand.badge ? (
                      <span
                        className={`mention-badge tp-badge is-${cand.badgeTone ?? "muted"}`}
                        data-tone={cand.badgeTone}
                      >
                        {cand.badge}
                      </span>
                    ) : null}
                  </span>
                </button>
              );
            })}
          </div>
        ))}
      </div>

      {/* Desktop fine-pointer footer: full untruncated detail + keyboard hints */}
      {!virtualKb && flat.length > 0 ? (
        <div className="tp-foot">
          <span className="tp-foot-detail ell">{activeCand?.detail ?? ""}</span>
          <span className="tp-foot-keys" aria-hidden="true">
            <span className="kbd">↑↓</span>
            <span className="kbd">↵</span>
            <span className="kbd">Esc</span>
          </span>
        </div>
      ) : null}
    </div>
  );
}
