import { SurfacePending } from "../../ui/SurfacePending.tsx";
import "./effective-preview.css";
import {
  type EffectiveLibraryPreview,
  type ExecutorId,
  type NativeSyncProblem,
  type NativeSyncStatus,
  resolveLibraryTarget,
} from "@ramulus/core";
import { formatNumber } from "@ramulus/i18n/runtime";
import { useEffect, useMemo, useRef, useState } from "react";
import { useHostStore, useHostTree } from "../../host.tsx";
import { type T, useLocale, useT } from "../../i18n.tsx";
import { ExecLogo, Icon, type IconName } from "../../icons.tsx";
import { useHostResource } from "../../model/use-host-resource.ts";
import { copyClientText } from "../../platform-io.ts";
import { useShell } from "../../shell/context.ts";
import { EmptyState } from "../../ui/EmptyState.tsx";
import { useActiveStrip } from "../use-active-strip.ts";
import { LibraryAgentMenu } from "./AgentAssignments.tsx";
import { type FilePreview, previewDiff, previewSources } from "./effective-preview.ts";
import { LibraryItemIcon } from "./LibraryItemIcon.tsx";
import { findPreviewEntry, type PreviewReference, ResourceReader } from "./ResourceReader.tsx";
import { LibraryScopeButton, LibrarySegmentedTabs, useLibraryScope, useLibrarySettings } from "./shared.tsx";
import { useLibraryEntries, useTargetCatalog } from "./TargetSelection.tsx";
import { inheritsParentTarget, type LibraryAgent, readsSharedSkill } from "./target-catalog.ts";

type Reader = { id: string; title: string; icon: IconName; count?: number; file?: FilePreview };
type Source = EffectiveLibraryPreview["instructionBlocks"][number]["source"];

function sourceLabel(t: T, source: Source) {
  switch (source) {
    case "global_native_file":
    case "native_file":
    case "workspace":
    case "global":
      return t(`library.instr.source.${source}`);
    case "profile":
      return t("library.nativeSync.kind.profile");
    case "suite":
      return t("library.section.short.suites");
    case "l0":
      return "L0";
  }
}

interface PreviewProps {
  workspaceId: string;
  initialSection?: string;
  conflict?: NativeSyncProblem;
  focusedExecutor?: ExecutorId | undefined;
  nativeStatus?: NativeSyncStatus | null | undefined;
}
export function EffectivePreviewButton(props: PreviewProps) {
  const t = useT();
  const api = useShell();
  const host = useHostStore();
  if (!host.client.libraryEffective) return null;
  return (
    <button
      type="button"
      className="btn sm lib-preview-open"
      title={t("library.instr.previewEffective")}
      aria-label={t("library.instr.previewEffective")}
      onClick={() =>
        api.overlays.dialog(() => <EffectivePreviewModal {...props} />, {
          title: t("library.instr.previewEffective"),
          cls: "wide library-editor-dialog lib-preview-dialog",
        })
      }
    >
      <Icon name="read" cls="sm" />
      <span>{t("library.instr.previewEffective")}</span>
    </button>
  );
}

export function EffectivePreviewModal({
  workspaceId,
  focusedExecutor,
  nativeStatus,
  initialSection,
  conflict,
}: PreviewProps) {
  const t = useT();
  const api = useShell();
  const host = useHostStore();
  const scope = useLibraryScope();
  // The reader can explore another workspace without changing the assignment form.
  const [workspace, setWorkspace] = useState(workspaceId);
  const active = scope.available.find((w) => w.id === workspace);
  const status = useHostResource(
    host,
    host.client.libraryNativeStatus ? "library:nativeStatus" : null,
    (signal) => host.client.libraryNativeStatus?.(signal) ?? Promise.resolve(null),
    { staleTimeMs: 15000, tags: ["library:native"], enabled: !!host.client.libraryNativeStatus },
  );
  const catalog = useTargetCatalog(status.data ?? nativeStatus, workspace);
  const [picked, setPicked] = useState(focusedExecutor);
  const agent = picked ? catalog.get(picked) : catalog.values().next().value;
  const entries = useLibraryEntries(workspace);
  const activeSetId = useLibrarySettings().activeInstructionSetId;
  const revisionKey = JSON.stringify([activeSetId, entries.map((e) => [e.id, e.revision])]);
  const request = useEffectiveRead(workspace, active ? agent?.id : undefined, revisionKey);
  const [detail, setDetail] = useState<{
    entry: string;
    row: PreviewReference;
    anchor: HTMLElement;
    scroll: number;
  } | null>(null);
  const restore = useRef<{ entry: string; anchor: HTMLElement; scroll: number } | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const drill = (entry: string, row: PreviewReference, anchor: HTMLElement) => {
    setDetail({
      entry,
      row,
      anchor,
      scroll: anchor.closest(".lp-scroll")?.scrollTop ?? 0,
    });
  };
  const back = () => {
    if (!detail) return;
    restore.current = detail;
    setDetail(null);
  };
  useEffect(() => {
    if (detail || !request.data || !restore.current) return;
    const { entry, anchor, scroll } = restore.current;
    restore.current = null;
    const pane = root.current?.querySelector(".lp-scroll");
    if (pane) pane.scrollTop = scroll;
    const fallback = root.current?.querySelector<HTMLElement>(".lp-nav-item[aria-current], .lp-agent");
    const restored = anchor.isConnected
      ? anchor
      : Array.from(pane?.querySelectorAll<HTMLElement>("[data-read-entry]") ?? []).find(
          (el) => el.dataset.readEntry === entry,
        );
    (restored ?? fallback)?.focus({ preventScroll: true });
  }, [detail, request.data]);

  const [section, selectSection] = useState(initialSection ?? "instruction");
  const related =
    workspace === workspaceId && conflict?.instructionIssue === "shared_path"
      ? (conflict.affectedExecutors ?? []).flatMap((id) => {
          const target = catalog.get(id);
          return target ? [target] : [];
        })
      : [];
  const available = !!active && !!agent && !!host.client.libraryEffective;
  return (
    <div className="lib-preview" ref={root}>
      <div className="lp-surfaces" hidden={!!detail}>
        <div className="lp-context">
          {related.length > 1 ? (
            <fieldset className="lp-related" aria-label={t("library.effective.agentLabel")}>
              {related.map((other) => (
                <button
                  key={other.id}
                  className="btn sm"
                  type="button"
                  aria-pressed={agent?.id === other.id}
                  onClick={() => setPicked(other.id)}
                >
                  <ExecLogo executor={other.logo} />
                  {other.name}
                </button>
              ))}
            </fieldset>
          ) : (
            <button
              type="button"
              className="lib-scope-trigger lp-agent"
              aria-haspopup="dialog"
              disabled={!catalog.size}
              onClick={(e) =>
                api.overlays.popover(
                  e.currentTarget,
                  (close) => (
                    <LibraryAgentMenu
                      catalog={catalog}
                      value={agent?.id ?? ""}
                      choose={(id) => {
                        setPicked(id);
                        close();
                      }}
                    />
                  ),
                  { role: "dialog", cls: "wide", focus: true, toggle: true },
                )
              }
            >
              {agent ? <ExecLogo executor={agent.logo} /> : <Icon name="agent" cls="sm" />}
              <span className="ell">{agent?.name ?? t("library.effective.agentLabel")}</span>
              <Icon name="down" cls="xs" />
            </button>
          )}
          <LibraryScopeButton
            showScopeGlobal={false}
            compactLabel
            scope={{
              ...scope,
              scopeValue: workspace,
              workspace: active ?? null,
              scopeWorkspaceId: workspace,
              isGlobal: false,
              setScope: setWorkspace,
            }}
          />
          <span className="lp-space" />
          {agent && !agent.installed ? <span className="lp-status">{t("set.agents.notInstalled")}</span> : null}
          {available ? (
            <button
              className="ibtn lp-refresh"
              type="button"
              disabled={request.loading}
              aria-label={t("right.refresh")}
              title={t("right.refresh")}
              onClick={request.refresh}
            >
              <Icon name="reload" cls="sm" />
            </button>
          ) : null}
        </div>
        {available && agent ? (
          request.data ? (
            <PreviewReader
              key={JSON.stringify([workspace, agent.id])}
              workspace={workspace}
              agent={agent}
              preview={request.data}
              drill={drill}
              compare={related.some((a) => a.id === agent.id) && section === initialSection}
              section={section}
              select={selectSection}
            />
          ) : (
            <PreviewPending request={request} />
          )
        ) : (
          <div className="lp-message" role="status">
            {!active
              ? t("library.agents.scopeMissing")
              : !catalog.size
                ? t("library.byAgent.noAgents")
                : !agent
                  ? t("library.delivery.review")
                  : t("library.delivery.unsupported")}
          </div>
        )}
      </div>
      {detail ? (
        <ResourceReader
          workspace={workspace}
          entryId={detail.entry}
          resolved={detail.row}
          agent={agent}
          status={status.data ?? nativeStatus}
          close={back}
        />
      ) : null}
    </div>
  );
}

type Drill = (entryId: string, row: PreviewReference, anchor: HTMLElement) => void;
type Selection = { section: string; select: (id: string) => void };

// File contents stay local to an open preview. A result from another Agent,
// workspace or read attempt must never become copyable, even for one frame.
export function useEffectiveRead(workspace: string, executor: string | undefined, revisionKey = "") {
  const host = useHostStore(),
    t = useT();
  const [epoch, bump] = useState(0);
  const key = useMemo(() => ({ workspace, executor, epoch, revisionKey }), [workspace, executor, epoch, revisionKey]);
  const [response, setResponse] = useState<{ key: typeof key; data?: EffectiveLibraryPreview; error?: string }>();
  const connected = useHostTree((state) => (host.connectionForWorkspace?.(workspace) ?? state.connection) === "live");
  useEffect(() => {
    const controller = new AbortController();
    // Do not start a disk read for a selection discarded in the same render cycle.
    queueMicrotask(() => {
      if (controller.signal.aborted || !key.executor || !host.client.libraryEffective) return;
      host.client
        .libraryEffective(key.workspace, key.executor, controller.signal)
        .then((data) => {
          if (!controller.signal.aborted) setResponse({ key, data });
        })
        .catch((err: unknown) => {
          if (!controller.signal.aborted)
            setResponse({ key, error: String(err instanceof Error ? err.message : err) || t("host.operation.failed") });
        });
    });
    return () => controller.abort();
  }, [key, host, t]);
  const result = response?.key === key ? response : null;
  const error = !executor
    ? t("library.byAgent.noAgents")
    : !host.client.libraryEffective
      ? t("library.delivery.unsupported")
      : result?.error && !connected
        ? t("library.offline")
        : result?.error;
  return { data: result?.data, loading: !result && !error, error, refresh: () => bump((n) => n + 1) };
}
export function PreviewPending({ request }: { request: ReturnType<typeof useEffectiveRead> }) {
  const t = useT();
  if (request.error)
    return (
      <div className="lp-message" role="alert">
        <span>{request.error}</span>
        <button type="button" className="btn sm" onClick={request.refresh}>
          {t("common.retry")}
        </button>
      </div>
    );
  return (
    <div className="lp-message">
      <SurfacePending variant="lines" labelKey="library.loading" />
    </div>
  );
}

function PreviewReader({
  preview,
  section,
  select,
  workspace,
  agent,
  compare,
  drill,
}: Selection & {
  drill: Drill;
  preview: EffectiveLibraryPreview;
  workspace: string;
  agent: LibraryAgent;
  compare: boolean;
}) {
  const t = useT();
  const locale = useLocale();
  const settings = useLibrarySettings();
  const entries = useLibraryEntries(workspace);
  const shared = useMemo(() => {
    const assigned = new Set(preview.skills.map((s) => s.name));
    return entries
      .filter(
        (e) =>
          e.resource.kind === "skill" &&
          !assigned.has(e.resource.name) &&
          readsSharedSkill(e, agent, settings.nativeSync.sharedAgentsSkillsDir, workspace),
      )
      .map((e) => e.resource.name);
  }, [agent, entries, preview.skills, settings.nativeSync.sharedAgentsSkillsDir, workspace]);
  const sources = useMemo(() => previewSources(preview), [preview]);
  const options: Reader[] = (
    [
      {
        id: "instruction",
        icon: "type",
        title: t("library.nativeSync.kind.instruction"),
        count: sources.assignments.length,
      },
      { id: "skill", icon: "sparkles", title: t("library.nativeSync.kind.skill"), count: preview.skills.length },
      { id: "mcp", icon: "server", title: t("library.nativeSync.kind.mcp"), count: preview.servers.length },
      { id: "hook", icon: "bolt", title: t("library.nativeSync.kind.hook"), count: preview.hooks.length },
      { id: "profile", icon: "agent", title: t("cap.nativeSubagents"), count: preview.subagents.length },
    ] satisfies Reader[]
  ).filter((x) => x.count > 0);
  const files = sources.files.map(
    (file): Reader => ({
      id: JSON.stringify([file.file.source, file.file.label]),
      title: file.file.label,
      icon: "file",
      file,
    }),
  );
  if (shared.length)
    files.push({ id: "shared", icon: "link", title: t("library.delivery.shared"), count: shared.length });
  const firstIssue = files.find((o) => o.file && sources.attention.includes(o.file));
  const current =
    (section === "files" ? (firstIssue ?? files[0]) : null) ??
    options.find((o) => o.id === section) ??
    files.find((o) => o.id === section) ??
    (section === "skill" && shared.length ? files.find((o) => o.id === "shared") : null) ??
    options[0] ??
    firstIssue ??
    files[0];
  const strip = useActiveStrip(current?.id ?? null);
  useEffect(() => {
    if (!current?.id) return;
    const rail = strip.current;
    const item = rail?.querySelector<HTMLElement>("[aria-current]");
    if (!rail || !item || rail.scrollHeight <= rail.clientHeight) return;
    if (item.offsetTop < rail.scrollTop || item.offsetTop + item.offsetHeight > rail.scrollTop + rail.clientHeight)
      rail.scrollTop = item.offsetTop - rail.clientHeight / 2 + item.offsetHeight / 2;
  }, [strip, current?.id]);
  const number = (n: number) => formatNumber(n, locale);
  if (!current)
    return (
      <div className="lp-message">
        <EmptyState surface="doc" scene="library" title={t("library.byAgent.empty", { agent: agent.name })} />
      </div>
    );
  const renderNav = ({ id, icon, title, count, file }: Reader) => {
    const warning = file && sources.attention.includes(file);

    return (
      <button
        type="button"
        key={id}
        className="lp-nav-item"
        aria-current={id === current.id ? "page" : undefined}
        tabIndex={id === current.id ? 0 : -1}
        title={title}
        aria-label={
          warning
            ? `${title} · ${t(file?.state === "unknown" ? "library.preview.unknown" : "library.preview.different")}`
            : title
        }
        onClick={() => select(id)}
      >
        <Icon name={icon} cls="sm" />
        <span className="ell">{title}</span>
        {count !== undefined ? <span className="num">{number(count)}</span> : null}
        {warning ? (
          <span className="lp-flag">
            <Icon name="info" cls="xs" />
          </span>
        ) : null}
      </button>
    );
  };
  const activeSet = settings.instructionSets.find((s) => s.id === preview.activeInstructionSetId);
  const setName =
    preview.activeInstructionSetId === "default"
      ? t("effort.default")
      : (activeSet?.name ?? preview.activeInstructionSetId);
  const file = current.file;
  const isInstructions = current.id === "instruction";
  const isShared = current.id === "shared";
  const tokens = isInstructions ? sources.tokens : file?.file.tokens;
  const copy = file?.file.text ?? (isInstructions ? sources.text : null);
  return (
    <>
      <div className="lp-layout">
        <div
          className="lp-nav"
          role="toolbar"
          aria-label={t("library.instr.previewEffective")}
          ref={strip}
          onKeyDown={(event) => {
            const nodes = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("button")];
            const here = nodes.indexOf(document.activeElement as HTMLButtonElement);
            if (here < 0 || event.altKey || event.ctrlKey || event.metaKey) return;
            const forward = event.key === "ArrowDown" || event.key === "ArrowRight";
            const back = event.key === "ArrowUp" || event.key === "ArrowLeft";
            const idx =
              event.key === "Home"
                ? 0
                : event.key === "End"
                  ? nodes.length - 1
                  : forward || back
                    ? (here + (forward ? 1 : -1) + nodes.length) % nodes.length
                    : -1;
            if (idx < 0) return;
            event.preventDefault();
            nodes[idx]?.focus();
            nodes[idx]?.click();
          }}
        >
          {options.length ? <div className="lp-nav-title">{t("library.preview.assigned")}</div> : null}
          {options.map(renderNav)}
          {files.length ? <div className="lp-nav-title">{t("library.preview.files")}</div> : null}
          {files.map(renderNav)}
        </div>
        <div className="lp-pane" key={current.id}>
          <div className="lp-heading">
            <div>
              <h4 title={current.title}>{current.title}</h4>
              <div className="lp-meta">
                {[
                  file
                    ? sourceLabel(t, file.file.source)
                    : isShared
                      ? t("library.delivery.written")
                      : isInstructions
                        ? t("library.effective.setLabel", { id: setName })
                        : t("library.preview.assigned"),
                  tokens !== undefined ? t("library.tokens", { count: tokens }) : "",
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </div>
            </div>
            {copy ? (
              <CopyText text={copy} label={t(file ? "library.preview.copyFile" : "library.preview.copyAssigned")} />
            ) : null}
          </div>
          {firstIssue && isInstructions ? (
            <button className="lp-alert" type="button" onClick={() => select(firstIssue.id)}>
              <Icon name="info" cls="sm" />
              <span>{t("library.preview.reviewFiles")}</span>
              <Icon name="chev" cls="xs" />
            </button>
          ) : null}
          {isInstructions && sources.unverified ? (
            <div className="lp-alert" role="status">
              <Icon name="info" cls="sm" />
              <span>{t("library.preview.unverified")}</span>
            </div>
          ) : null}
          <div className="lp-scroll">
            {file ? (
              <NativeFileReader item={file} compare={compare} />
            ) : isInstructions ? (
              <ol className="lp-instructions">
                {sources.assignments.map((b, i) => (
                  <li key={JSON.stringify([b.source, b.label])}>
                    <div className="lp-title">
                      <span className="lp-ordinal num">{number(i + 1)}</span>
                      <button
                        type="button"
                        className="lr-link"
                        data-read-entry={
                          findPreviewEntry(entries, "instruction", { name: b.label, entryId: b.entryId })?.id
                        }
                        onClick={(e) => {
                          const row = { name: b.label, text: b.text, entryId: b.entryId, revision: b.revision };
                          const entry = findPreviewEntry(entries, "instruction", row);
                          if (entry) drill(entry.id, row, e.currentTarget);
                        }}
                        disabled={!findPreviewEntry(entries, "instruction", { name: b.label, entryId: b.entryId })}
                      >
                        {b.label}
                        <Icon name="chev" cls="xs" />
                      </button>
                      <span className="lp-origin">{sourceLabel(t, b.source)}</span>
                    </div>
                    <div className="lp-prose" dir="auto">
                      {b.text}
                    </div>
                  </li>
                ))}
              </ol>
            ) : (
              <Resources
                drill={drill}
                preview={preview}
                id={current.id}
                workspace={workspace}
                agent={agent}
                shared={shared}
              />
            )}
          </div>
        </div>
      </div>
      <div className="lp-foot">
        <Icon name="info" cls="sm" />
        <span>{t("library.preview.note")}</span>
      </div>
    </>
  );
}

function CopyText({ text, label }: { text: string; label: string }) {
  const t = useT(),
    api = useShell();
  return (
    <button
      type="button"
      className="btn sm lp-copy"
      aria-label={label}
      title={label}
      onClick={() =>
        void copyClientText(text, api.platform).then((ok) =>
          api.overlays.toast(t(ok ? "set.copied" : "common.copyFailed"), { kind: ok ? "ok" : "err" }),
        )
      }
    >
      <Icon name="copy" cls="xs" />
      <span>{label}</span>
    </button>
  );
}

export function NativeFileReader({
  item,
  proposed = false,
  compare = false,
}: {
  item: FilePreview;
  proposed?: boolean;
  compare?: boolean;
}) {
  const t = useT();
  const lines = useMemo(() => previewDiff(item), [item]);
  const [mode, setMode] = useState(proposed ? "assigned" : "raw");
  const [diff, setDiff] = useState(!!lines);
  if (item.state === "external" && (compare || proposed) && item.expected) {
    return (
      <>
        <div className="lp-file-tools">
          <span className="lp-meta">{t("library.preview.onDisk")}</span>
        </div>
        <pre className="lp-code lp-raw" dir="auto">
          {item.file.text}
        </pre>
        <div className="lp-file-tools">
          <span className="lp-meta">{t("library.preview.assigned")}</span>
        </div>
        <pre className="lp-code lp-raw lp-proposed" dir="auto">
          {item.expected}
        </pre>
      </>
    );
  }
  const warn = item.state === "different" || item.state === "unknown";
  return (
    <>
      {item.state !== "external" ? (
        <div className="lp-file-tools">
          <span className={warn ? "lp-flag" : "lp-match"}>
            <Icon name={warn ? "info" : "check"} cls="sm" />
            {t(
              item.state === "same"
                ? "library.preview.same"
                : item.state === "different"
                  ? "library.preview.different"
                  : "library.preview.unknown",
            )}
          </span>
          {lines ? (
            <LibrarySegmentedTabs
              ariaLabel={t("library.revisions.diffTitle")}
              value={diff ? "diff" : "raw"}
              onChange={(v) => setDiff(v === "diff")}
              options={[
                { value: "diff", label: t("library.revisions.viewDiff") },
                { value: "raw", label: t(proposed ? "library.preview.assigned" : "library.revisions.viewRaw") },
              ]}
            />
          ) : proposed && item.state !== "unknown" ? (
            <LibrarySegmentedTabs
              ariaLabel={t("library.revisions.diffTitle")}
              value={mode}
              onChange={setMode}
              options={[
                { value: "raw", label: t("library.preview.onDisk") },
                { value: "assigned", label: t("library.preview.assigned") },
              ]}
            />
          ) : null}
        </div>
      ) : null}
      {diff && lines ? (
        <div className="lp-comparison">
          <div className="lp-legend">
            <span>− {t("library.preview.onDisk")}</span>
            <span>+ {t("library.preview.assigned")}</span>
          </div>
          <pre className="lp-code">
            {lines.map((line) => (
              <span key={`${line.oldLine}-${line.newLine}`} className={`lp-line is-${line.kind}`}>
                <span className="lp-sign">{line.kind === "equal" ? " " : line.kind === "del" ? "−" : "+"}</span>
                <span>{line.text || " "}</span>
              </span>
            ))}
          </pre>
        </div>
      ) : (
        <pre className="lp-code lp-raw" dir="auto">
          {proposed && mode === "assigned" && item.state !== "unknown" ? item.expected : item.file.text}
        </pre>
      )}
    </>
  );
}

function Resources({
  preview,
  id,
  workspace,
  agent,
  shared,
  drill,
}: {
  drill: Drill;
  preview: EffectiveLibraryPreview;
  id: string;
  workspace: string;
  agent: LibraryAgent;
  shared: string[];
}) {
  const t = useT();
  const entries = useLibraryEntries(workspace);
  const kind = id === "shared" ? "skill" : id === "skill" || id === "mcp" || id === "hook" ? id : "profile";
  const rows: (PreviewReference & { detail?: string | null | undefined; tools?: string[] })[] =
    id === "shared"
      ? shared.map((name) => ({ name, shared: true }))
      : id === "skill"
        ? preview.skills.map((s) => ({ ...s, detail: s.routed ? t("library.skill.routerShort") : undefined }))
        : id === "mcp"
          ? preview.servers.map((s) => ({
              ...s,
              detail: [s.transport, t(s.routed ? "library.mcp.modeShared" : "library.mcp.modeDirect")].join(" · "),
              tools: s.disabledTools,
            }))
          : id === "hook"
            ? preview.hooks.map((h) => ({
                ...h,
                entryId: h.entryId ?? h.id,
                detail: h.event === h.nativeEvent ? h.event : `${h.event} → ${h.nativeEvent}`,
              }))
            : preview.subagents.map((a) => ({ ...a, detail: a.model }));
  return (
    <ul className="lp-resources">
      {rows.map((row) => {
        const entry = findPreviewEntry(entries, kind, row);
        const source = entry ? resolveLibraryTarget(entry, workspace, agent.id).source : "none";
        const origin =
          id === "shared"
            ? t("library.delivery.shared")
            : entry && inheritsParentTarget(entry, agent, workspace)
              ? t("library.delivery.parent")
              : source === "global" || source === "workspace"
                ? sourceLabel(t, source)
                : "";
        const summary =
          row.revision && entry?.revision !== row.revision
            ? t("library.revisions.rev", { rev: row.revision })
            : entry?.resource.kind === "skill" || entry?.resource.kind === "profile"
              ? entry.resource.description
              : entry?.note;
        return (
          <li key={row.entryId ?? row.name}>
            <button
              type="button"
              className="lr-open"
              data-read-entry={entry?.id}
              disabled={!entry}
              onClick={(event) => {
                if (entry) drill(entry.id, row, event.currentTarget);
              }}
            >
              <LibraryItemIcon kind={kind} name={row.name} size={34} />
              <div>
                <strong>{row.name}</strong>
                {summary ? <p>{summary}</p> : null}
                {row.detail ? <small>{row.detail}</small> : null}
                {row.tools?.length ? (
                  <small>
                    {t("context.mcpDrawer.disabledTools", { n: row.tools.length })} · {row.tools.join(", ")}
                  </small>
                ) : null}
              </div>
              {origin ? <span className="lp-origin">{origin}</span> : null}
              {entry ? <Icon name="chev" cls="xs" /> : <span>{t("library.reader.unavailable")}</span>}
            </button>
          </li>
        );
      })}
    </ul>
  );
}
