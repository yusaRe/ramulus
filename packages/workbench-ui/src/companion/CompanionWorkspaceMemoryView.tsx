import { SurfacePending } from "../ui/SurfacePending.tsx";
import "./companion-dest-styles.ts";
import type { CompanionMemoryRun, CompanionMemoryTier, CompanionMemoryTopicFile, CompanionRef } from "@ramulus/core";
import { useMemo, useRef, useState } from "react";
import { useConnectionOverview } from "../host/use-connection-state.ts";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { useShell } from "../shell/context.ts";
import { WizardFooter, WizardSection } from "../ui/Wizard.tsx";
import { CompanionOfflineBanner } from "./CompanionCreateWizard.tsx";
import {
  rawCompanionId,
  resolveCompanionFromList,
  useCompanionActions,
  useCompanionMemory,
  useCompanionSummary,
  useCompanionsDirectory,
} from "./use-companion.ts";

const HOT_MEMORY_BUDGET_BYTES = 4096;

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KiB`;
}

function WriteMemoryDialog({
  initialTier,
  initialTopic,
  initialTitle,
  initialContent,
  initialPinned,
  initialExpires,
  initialRelPath,
  onSave,
  onClose,
}: {
  initialTier: "hot" | "warm";
  initialTopic?: string | undefined;
  initialTitle?: string | undefined;
  initialContent?: string | undefined;
  initialPinned?: boolean | undefined;
  initialExpires?: string | undefined;
  initialRelPath?: string | undefined;
  onSave: (input: {
    tier: "hot" | "warm";
    topic?: string;
    relPath?: string;
    title?: string;
    content: string;
    pinned?: boolean;
    expires?: string | null;
    indexSummary?: string;
  }) => Promise<boolean>;
  onClose: () => void;
}) {
  const t = useT();
  const [memTier, setMemTier] = useState<"hot" | "warm">(initialTier);
  const [topic, setTopic] = useState(initialTopic ?? "");
  const [title, setTitle] = useState(initialTitle ?? "");
  const [content, setContent] = useState(initialContent ?? "");
  const [pinned, setPinned] = useState(Boolean(initialPinned));
  const [expires, setExpires] = useState(initialExpires ?? "");
  const [indexSummary, setIndexSummary] = useState("");
  const [busy, setBusy] = useState(false);

  const canSave = Boolean(content.trim() && (memTier === "hot" || topic.trim() || initialRelPath));

  return (
    <div className="wiz-form">
      <div className="wiz-body">
        {!initialRelPath ? (
          <WizardSection title={t("companion.memory")}>
            <fieldset className="seg" aria-label={t("companion.memory")}>
              {(["hot", "warm"] as const).map((tierOpt) => (
                <button
                  key={tierOpt}
                  type="button"
                  aria-pressed={memTier === tierOpt}
                  onClick={() => setMemTier(tierOpt)}
                >
                  {t(`companion.memory.tier.${tierOpt}`)}
                </button>
              ))}
            </fieldset>
          </WizardSection>
        ) : null}

        {memTier === "warm" ? (
          <>
            <WizardSection title={t("companion.memory.namePlaceholder")}>
              <input
                className="input"
                value={topic}
                disabled={Boolean(initialRelPath)}
                placeholder="release-policy"
                onChange={(e) => setTopic(e.target.value)}
              />
            </WizardSection>
            <WizardSection title={t("common.name")}>
              <input
                className="input"
                value={title}
                placeholder={topic || "Topic title"}
                onChange={(e) => setTitle(e.target.value)}
              />
            </WizardSection>
          </>
        ) : null}

        <WizardSection title={t("companion.memory.contentPlaceholder")}>
          <textarea
            className="input mono"
            rows={8}
            value={content}
            placeholder={memTier === "hot" ? "# Memory\n\n## Core Preferences\n- ..." : "- Clean Markdown notes..."}
            onChange={(e) => setContent(e.target.value)}
          />
        </WizardSection>

        {memTier === "warm" ? (
          <WizardSection title={t("companion.memory.pinned")}>
            <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
              <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: "var(--text-nav)" }}>
                <input type="checkbox" checked={pinned} onChange={(e) => setPinned(e.target.checked)} />
                <span>{t("companion.memory.pin")}</span>
              </label>
              <input
                className="input"
                type="date"
                style={{ width: 170 }}
                value={expires}
                aria-label="expires"
                onChange={(e) => setExpires(e.target.value)}
              />
              {!initialRelPath ? (
                <input
                  className="input"
                  style={{ flex: 1, minWidth: 180 }}
                  value={indexSummary}
                  placeholder="MEMORY.md index summary (optional)"
                  onChange={(e) => setIndexSummary(e.target.value)}
                />
              ) : null}
            </div>
          </WizardSection>
        ) : null}
      </div>

      <WizardFooter
        onCancel={onClose}
        primaryType="button"
        primaryLabel={t("common.save")}
        primaryDisabled={!canSave || busy}
        onPrimary={() => {
          if (!canSave) return;
          setBusy(true);
          void onSave({
            tier: memTier,
            ...(memTier === "warm" && topic.trim() ? { topic: topic.trim() } : {}),
            ...(initialRelPath ? { relPath: initialRelPath } : {}),
            ...(memTier === "warm" && title.trim() ? { title: title.trim() } : {}),
            content: content.trim(),
            ...(memTier === "warm" ? { pinned, expires: expires.trim() || null } : {}),
            ...(memTier === "warm" && indexSummary.trim() ? { indexSummary: indexSummary.trim() } : {}),
          })
            .then((ok) => {
              if (ok) onClose();
            })
            .finally(() => setBusy(false));
        }}
      />
    </div>
  );
}

export interface CompanionWorkspaceMemoryViewProps {
  companionRef?: CompanionRef | null;
}

export function CompanionWorkspaceMemoryView({ companionRef }: CompanionWorkspaceMemoryViewProps) {
  const api = useShell();
  const t = useT();
  const conn = useConnectionOverview();

  const { allCompanions, primaryCompanion } = useCompanionsDirectory();
  const summaryState = useCompanionSummary(companionRef);
  const companion =
    summaryState.companion ??
    resolveCompanionFromList(allCompanions, companionRef, primaryCompanion?.companionId) ??
    null;
  const companionId = companion?.companionId ?? (companionRef ? rawCompanionId(companionRef.companionId) : null);
  const { exec, openFile, openPanel } = useCompanionActions();

  const [tier, setTier] = useState<CompanionMemoryTier | "all">("all");
  const [filterText, setFilterText] = useState("");
  const [draggingInbox, setDraggingInbox] = useState(false);
  const [secretError, setSecretError] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [busyOrganize, setBusyOrganize] = useState(false);

  const inboxInputRef = useRef<HTMLInputElement>(null);

  const {
    overview,
    files,
    runs,
    loading: memLoading,
    error: memError,
    refresh: refreshMem,
    readMemoryFile,
    writeMemory,
    pinMemory,
    archiveMemory,
    deleteMemory,
    organizeMemory,
    rollbackMemoryRun,
    resolveMemoryConflict,
  } = useCompanionMemory(companionId, tier !== "all" ? { tier } : undefined);

  const visibleFiles = useMemo(() => {
    const q = filterText.trim().toLowerCase();
    if (!q) return files;
    return files.filter((f) => `${f.relPath} ${f.topic} ${f.title} ${f.summary}`.toLowerCase().includes(q));
  }, [files, filterText]);

  const hotUsedBytes = overview?.hotBytes ?? 0;
  const hotLimitBytes = overview?.hotLimitBytes ?? HOT_MEMORY_BUDGET_BYTES;
  const hotRatio = Math.min(1, hotUsedBytes / Math.max(1, hotLimitBytes));
  const hotPct = Math.min(100, Math.round(hotRatio * 100));

  const runsWithPendingConflicts = useMemo(
    () => runs.filter((r) => r.status === "needs_confirmation" && r.conflicts.some((c) => c.status === "pending")),
    [runs],
  );

  const openWriteMemoryDialog = async (existing?: CompanionMemoryTopicFile) => {
    let initialContent = "";
    let initialTitle = existing?.title ?? "";
    let initialPinned = existing?.pinned ?? false;
    let initialExpires = existing?.expires ?? "";
    if (existing) {
      try {
        const loaded = await readMemoryFile(existing.relPath);
        if (loaded) {
          initialContent = existing.tier === "hot" ? loaded.content : loaded.body;
          initialTitle = loaded.frontmatter.title ?? existing.title;
          initialPinned = Boolean(loaded.frontmatter.pinned);
          initialExpires = loaded.frontmatter.expires ?? "";
        }
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : String(err));
        return;
      }
    }

    api.overlays.dialog(
      (close) => (
        <WriteMemoryDialog
          initialTier={existing ? (existing.tier === "hot" ? "hot" : "warm") : tier === "hot" ? "hot" : "warm"}
          initialTopic={existing?.topic}
          initialTitle={initialTitle}
          initialContent={initialContent}
          initialPinned={initialPinned}
          initialExpires={initialExpires}
          initialRelPath={existing?.relPath}
          onClose={close}
          onSave={async (input) => {
            setSecretError(null);
            setErrorMsg(null);
            const res = await writeMemory(input);
            if (res.error) {
              if (res.error.toLowerCase().includes("secret")) {
                setSecretError(t("companion.memory.secretBlocked"));
              } else {
                setErrorMsg(res.error);
              }
              return false;
            }
            return true;
          }}
        />
      ),
      { title: existing ? existing.relPath : t("companion.memory.upsert"), cls: "wiz" },
    );
  };

  const handleOrganize = async (mode: "sweep" | "extract") => {
    setBusyOrganize(true);
    setErrorMsg(null);
    try {
      const res = await organizeMemory(mode, mode === "extract");
      if (res.error) setErrorMsg(res.error);
    } finally {
      setBusyOrganize(false);
    }
  };

  const handleUploadInbox = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0 || !companionId) return;
    setErrorMsg(null);
    const companionUploadFn = api.host.client.companion?.uploadAttachment;
    const targetWs = (api.host.getState().workspaces ?? [])[0]?.id ?? "";
    const wsUploadFn = api.host.client.uploadAttachment;
    if (!companionUploadFn && (!wsUploadFn || !targetWs)) {
      setErrorMsg(t("companion.actionRequiresHost"));
      return;
    }
    try {
      const uploaded = [];
      for (const file of Array.from(fileList)) {
        const isImg = file.type.startsWith("image/");
        const payload = {
          data: file,
          name: file.name || "file",
          mime: file.type || "application/octet-stream",
          kind: isImg ? ("image" as const) : ("file" as const),
        };
        const ref = companionUploadFn
          ? await companionUploadFn(companionId, payload)
          : wsUploadFn
            ? await wsUploadFn(targetWs, payload)
            : undefined;
        if (ref) uploaded.push(ref);
      }
      if (uploaded.length > 0) {
        const res = await exec("companion.send", {
          companionId,
          text: uploaded.map((a) => a.name).join(", "),
          attachments: uploaded,
          mode: "queue",
        });
        if (res.error) setErrorMsg(res.error);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : t("companion.err.uploadFailed"));
    } finally {
      if (inboxInputRef.current) inboxInputRef.current.value = "";
    }
  };

  if (!companion) return null;

  return (
    <div className="companion-doc-scroll">
      <div className="companion-doc">
        {!conn.online ? (
          <CompanionOfflineBanner message={conn.tipText || conn.statusText || t("companion.hostOfflineBanner")} />
        ) : null}

        <header className="companion-page-head">
          <div>
            <div className="eyebrow">
              <Icon name="lock" cls="xs" />
              <span>{t("companion.view.workspace")}</span>
            </div>
            <h1>{t("companion.memory")}</h1>
            <p className="lead">{t("companion.memory.lead")}</p>
          </div>
          <div className="companion-page-head-acts">
            <button type="button" className="btn sm" onClick={() => void refreshMem()}>
              <Icon name="reload" cls="xs" />
              <span>{t("companion.action.refresh")}</span>
            </button>
            <button type="button" className="btn primary sm" onClick={() => void openWriteMemoryDialog()}>
              <Icon name="plus" cls="xs" />
              <span>{t("companion.memory.upsert")}</span>
            </button>
          </div>
        </header>

        {overview?.hotSecretWarning || secretError ? (
          <div className="companion-secret-alert" role="alert">
            <Icon name="shield" cls="xs" />
            <span style={{ flex: 1 }}>{secretError ?? overview?.hotSecretWarning}</span>
            {secretError ? (
              <button type="button" className="btn xs ghost" onClick={() => setSecretError(null)}>
                {t("common.close")}
              </button>
            ) : null}
          </div>
        ) : null}

        {errorMsg || memError ? (
          <div className="notice err" role="alert">
            <span>{errorMsg ?? memError}</span>
            {errorMsg ? (
              <button type="button" className="btn xs ghost" onClick={() => setErrorMsg(null)}>
                {t("common.close")}
              </button>
            ) : null}
          </div>
        ) : null}

        {/* 1. L1 Hot Memory Health Card & Silent-First Organize */}
        <section className="companion-memory-health">
          <div className="companion-memory-health-top">
            <div>
              <h2>{t("companion.memory.hotBudget", { used: hotUsedBytes, limit: hotLimitBytes })}</h2>
              <span className="muted" style={{ fontSize: "var(--text-caption)" }}>
                MEMORY.md ({formatBytes(hotUsedBytes)} / 4.0 KiB)
              </span>
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <span className={`tag num${hotRatio >= 1 ? " err" : hotRatio >= 0.8 ? " att" : " ok"}`}>
                {formatBytes(hotUsedBytes)} / 4.0 KiB ({hotPct}%)
              </span>
              <button
                type="button"
                className="btn sm"
                disabled={busyOrganize}
                onClick={() => void handleOrganize("sweep")}
              >
                {t("companion.memory.compact.dryRun")}
              </button>
              <button
                type="button"
                className="btn sm primary"
                disabled={busyOrganize}
                onClick={() => void handleOrganize("extract")}
              >
                <Icon name="spark" cls="xs" />
                <span>{t("companion.memory.compact.run")}</span>
              </button>
            </div>
          </div>

          <div className="companion-budget-track">
            <div
              className="companion-budget-fill"
              data-status={hotRatio >= 1 ? "over_100" : hotRatio >= 0.8 ? "warn_80" : "ok"}
              style={{ width: `${hotPct}%` }}
            />
          </div>
        </section>

        {/* 2. Major Contradiction / Risk Confirmation Cards (Quiet: ONLY shown when attention needed) */}
        {runsWithPendingConflicts.length > 0 ? (
          <section className="companion-card">
            <div className="companion-section-head">
              <h2>
                {t("companion.memory.compact.conflicts", {
                  n: runsWithPendingConflicts.reduce(
                    (n, r) => n + r.conflicts.filter((c) => c.status === "pending").length,
                    0,
                  ),
                })}
              </h2>
            </div>
            <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              {runsWithPendingConflicts.map((run) =>
                run.conflicts
                  .filter((c) => c.status === "pending")
                  .map((conflict) => (
                    <div key={conflict.conflictId} className="companion-memory-entry is-pinned">
                      <div className="companion-memory-entry-top">
                        <div>
                          <b>{conflict.title}</b>
                          <div className="muted mono" style={{ fontSize: "var(--text-caption)" }}>
                            {conflict.relPath}
                          </div>
                        </div>
                        <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                          <button
                            type="button"
                            className="btn xs"
                            onClick={() => void resolveMemoryConflict(run.runId, conflict.conflictId, "keep_existing")}
                          >
                            {t("companion.memory.compact.keepExisting")}
                          </button>
                          {conflict.kind !== "secret_rejected" ? (
                            <button
                              type="button"
                              className="btn xs primary"
                              onClick={() =>
                                void resolveMemoryConflict(run.runId, conflict.conflictId, "accept_proposed")
                              }
                            >
                              {t("companion.memory.compact.acceptIncoming")}
                            </button>
                          ) : null}
                          <button
                            type="button"
                            className="btn xs ghost"
                            onClick={() => void resolveMemoryConflict(run.runId, conflict.conflictId, "dismiss")}
                          >
                            {t("common.close")}
                          </button>
                        </div>
                      </div>
                      <p className="muted" style={{ fontSize: "var(--text-caption)" }}>
                        {conflict.summary}
                      </p>
                      <div className="companion-compaction-diff">
                        <pre className="companion-compaction-pane is-old">{conflict.existingSnippet}</pre>
                        <pre className="companion-compaction-pane is-new">{conflict.proposedSnippet}</pre>
                      </div>
                    </div>
                  )),
              )}
            </div>
          </section>
        ) : null}

        {/* 3. Private Three-Tier Markdown Memory Browser */}
        <section className="companion-card">
          <div className="companion-section-head">
            <h2>{t("companion.memory")}</h2>
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
              <div className="seg">
                {(["all", "hot", "warm", "archive"] as const).map((tierVal) => (
                  <button key={tierVal} type="button" aria-pressed={tier === tierVal} onClick={() => setTier(tierVal)}>
                    {tierVal === "all" ? t("companion.studio.cat.all") : t(`companion.memory.tier.${tierVal}`)}
                  </button>
                ))}
              </div>
              <input
                className="input"
                style={{ width: 200, height: 32 }}
                value={filterText}
                placeholder={t("companion.memory.search")}
                onChange={(e) => setFilterText(e.target.value)}
              />
            </div>
          </div>

          {memLoading && visibleFiles.length === 0 ? (
            <SurfacePending variant="lines" labelKey="file.loading" />
          ) : visibleFiles.length === 0 ? (
            <div className="empty-note">{t("companion.memory.emptyBody")}</div>
          ) : (
            <div className="companion-memory-list">
              {visibleFiles.map((file) => (
                <article key={file.relPath} className={`companion-memory-entry${file.pinned ? " is-pinned" : ""}`}>
                  <div className="companion-memory-entry-top">
                    <div className="companion-memory-badges">
                      <b>{file.title}</b>
                      <span className="tag">{t(`companion.memory.tier.${file.tier}`)}</span>
                      {file.pinned ? <span className="tag ok">{t("companion.memory.pinned")}</span> : null}
                      {file.expires ? <span className="tag att">exp {file.expires}</span> : null}
                      <span className="tag num">{formatBytes(file.sizeBytes)}</span>
                      {file.accessCount > 0 ? <span className="tag num">{file.accessCount}×</span> : null}
                      {file.secretWarning ? <span className="tag err">secret</span> : null}
                    </div>
                    <div style={{ display: "flex", gap: 6 }}>
                      {file.tier === "warm" ? (
                        <button
                          type="button"
                          className="btn xs ghost"
                          onClick={() => void pinMemory(file.relPath, !file.pinned)}
                        >
                          <Icon name="pin" cls="xs" />
                          <span>{file.pinned ? t("companion.memory.unpin") : t("companion.memory.pin")}</span>
                        </button>
                      ) : null}
                      {file.tier !== "archive" ? (
                        <button type="button" className="btn xs ghost" onClick={() => void openWriteMemoryDialog(file)}>
                          <Icon name="edit" cls="xs" />
                        </button>
                      ) : null}
                      <button
                        type="button"
                        className="btn xs ghost"
                        onClick={() => openFile(file.relPath, { companionId: companion.companionId })}
                      >
                        <Icon name="file" cls="xs" />
                      </button>
                      {file.tier === "warm" ? (
                        <button type="button" className="btn xs ghost" onClick={() => void archiveMemory(file.relPath)}>
                          <Icon name="archive" cls="xs" />
                        </button>
                      ) : null}
                      {file.tier !== "hot" ? (
                        <button
                          type="button"
                          className="btn xs danger ghost"
                          onClick={() => void deleteMemory(file.relPath)}
                        >
                          <Icon name="trash" cls="xs" />
                        </button>
                      ) : null}
                    </div>
                  </div>
                  <div className="muted mono" style={{ fontSize: "var(--text-caption)" }}>
                    {file.relPath}
                    {file.updated ? ` · ${file.updated}` : ""}
                  </div>
                  {file.summary ? (
                    <p style={{ fontSize: "var(--text-nav)", lineHeight: 1.5, marginTop: 4 }}>{file.summary}</p>
                  ) : null}
                </article>
              ))}
            </div>
          )}
        </section>

        {/* 4. Silent Consolidation & Write History with 1-Click Rollback */}
        {runs.length > 0 ? (
          <section className="companion-card">
            <div className="companion-section-head">
              <h2>{t("companion.memory.compact.title")}</h2>
              <span className="tag num">{runs.length}</span>
            </div>
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              {runs.slice(0, 10).map((run: CompanionMemoryRun) => (
                <div key={run.runId} className="companion-card is-subtle" style={{ padding: 12 }}>
                  <div className="companion-section-head">
                    <div>
                      <b>{run.summary}</b>
                      <div className="muted" style={{ fontSize: "var(--text-caption)" }}>
                        {run.kind} · {run.status}
                        {run.changedFiles.length > 0 ? ` · ${run.changedFiles.join(", ")}` : ""}
                      </div>
                    </div>
                    {run.snapshotId && run.status === "applied" ? (
                      <button type="button" className="btn xs" onClick={() => void rollbackMemoryRun(run.runId)}>
                        <Icon name="undo" cls="xs" />
                        <span>{t("companion.memory.compact.rollback")}</span>
                      </button>
                    ) : null}
                  </div>
                </div>
              ))}
            </div>
          </section>
        ) : null}

        {/* 5. Companion Directory Shortcuts & inbox/ Dropzone */}
        <section className="companion-card">
          <div className="companion-section-head">
            <div>
              <h2>{t("companion.inspector.fileTree")}</h2>
              <span className="muted mono" style={{ fontSize: "var(--text-caption)" }}>
                {companion.workspacePath}
              </span>
            </div>
            <div className="companion-page-head-acts">
              <button
                type="button"
                className="btn xs ghost"
                onClick={() => openFile("MEMORY.md", { companionId: companion.companionId })}
              >
                <Icon name="file" cls="xs" />
                <span>MEMORY.md</span>
              </button>
              <button
                type="button"
                className="btn xs ghost"
                onClick={() => openFile("SOUL.md", { companionId: companion.companionId })}
              >
                <Icon name="file" cls="xs" />
                <span>SOUL.md</span>
              </button>
              <button
                type="button"
                className="btn xs ghost"
                onClick={() => openFile("AGENTS.md", { companionId: companion.companionId })}
              >
                <Icon name="file" cls="xs" />
                <span>AGENTS.md</span>
              </button>
              <button
                type="button"
                className="btn sm"
                onClick={() => {
                  openPanel("files");
                  api.setRight(true);
                }}
              >
                <Icon name="folderOpen" cls="xs" />
                <span>{t("companion.panel.files")}</span>
              </button>
            </div>
          </div>

          <label
            className={`companion-dropzone${draggingInbox ? " is-drag" : ""}`}
            onDragOver={(e) => {
              e.preventDefault();
              setDraggingInbox(true);
            }}
            onDragLeave={() => setDraggingInbox(false)}
            onDrop={(e) => {
              e.preventDefault();
              setDraggingInbox(false);
              void handleUploadInbox(e.dataTransfer.files);
            }}
          >
            <div>
              <b>inbox/</b>
              <div className="muted" style={{ fontSize: "var(--text-caption)" }}>
                {t("comp.attachFiles")}
              </div>
            </div>
            <div>
              <input
                ref={inboxInputRef}
                type="file"
                multiple
                hidden
                onChange={(e) => void handleUploadInbox(e.target.files)}
              />
              <span className="btn sm">
                <Icon name="importData" cls="xs" />
                <span>{t("comp.attachFiles")}</span>
              </span>
            </div>
          </label>
        </section>
      </div>
    </div>
  );
}
