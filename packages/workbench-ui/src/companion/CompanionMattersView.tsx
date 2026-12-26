import { SurfacePending } from "../ui/SurfacePending.tsx";
import "./companion-dest-styles.ts";
import type { Agent, CompanionDelegation, CompanionRef, CompanionWorkerSession } from "@ramulus/core";
import { useMemo, useState } from "react";
import { useConnectionOverview } from "../host/use-connection-state.ts";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { Markdown } from "../markdown.tsx";
import { useShell } from "../shell/context.ts";
import { useUi } from "../state/ui-store.ts";
import { EmptyState } from "../ui/EmptyState.tsx";
import { WizardFooter, WizardSection } from "../ui/Wizard.tsx";
import { agentKey, graphKey } from "../workbench/keys.ts";
import { CompanionOfflineBanner } from "./CompanionCreateWizard.tsx";
import { CompanionDelegationCard } from "./CompanionDelegationCard.tsx";
import { openCompanionDelegationWizard } from "./CompanionDelegationWizard.tsx";
import { CompanionWorkAvatar } from "./CompanionWorkAvatar.tsx";
import { workerDisplayStatus } from "./display-status.ts";
import {
  rawCompanionId,
  resolveCompanionFromList,
  useCompanionActions,
  useCompanionDelegations,
  useCompanionFiles,
  useCompanionMatters,
  useCompanionSummary,
  useCompanionsDirectory,
  useCompanionWorkers,
} from "./use-companion.ts";

function CreateMatterDialog({
  onSubmit,
  onClose,
}: {
  onSubmit: (input: { title: string; notes: string }) => Promise<boolean>;
  onClose: () => void;
}) {
  const t = useT();
  const [title, setTitle] = useState("");
  const [notes, setNotes] = useState("");
  const [busy, setBusy] = useState(false);

  return (
    <div className="wiz-form">
      <div className="wiz-body">
        <WizardSection title={t("common.name")}>
          <input
            className="input"
            placeholder={t("companion.matters.newPlaceholder")}
            value={title}
            onChange={(e) => setTitle(e.target.value)}
          />
        </WizardSection>

        <WizardSection title={t("companion.matters.newPrompt")}>
          <textarea className="input" rows={4} value={notes} onChange={(e) => setNotes(e.target.value)} />
        </WizardSection>
      </div>

      <WizardFooter
        onCancel={onClose}
        primaryType="button"
        primaryLabel={t("companion.matters.create")}
        primaryDisabled={!title.trim() || busy}
        onPrimary={() => {
          if (!title.trim()) return;
          setBusy(true);
          void onSubmit({ title: title.trim(), notes: notes.trim() })
            .then((ok) => {
              if (ok) onClose();
            })
            .finally(() => setBusy(false));
        }}
      />
    </div>
  );
}

function StartWorkerDialog({
  onSubmit,
  onClose,
}: {
  onSubmit: (input: { title: string; brief: string }) => Promise<boolean>;
  onClose: () => void;
}) {
  const t = useT();
  const [title, setTitle] = useState("");
  const [brief, setBrief] = useState("");
  const [busy, setBusy] = useState(false);

  return (
    <div className="wiz-form">
      <div className="wiz-body">
        <WizardSection title={t("common.name")}>
          <input className="input" value={title} onChange={(e) => setTitle(e.target.value)} />
        </WizardSection>

        <WizardSection title={t("companion.worker.title")}>
          <textarea className="input" rows={4} value={brief} onChange={(e) => setBrief(e.target.value)} />
        </WizardSection>
      </div>

      <WizardFooter
        onCancel={onClose}
        primaryType="button"
        primaryLabel={t("companion.worker.start")}
        primaryDisabled={!title.trim() || !brief.trim() || busy}
        onPrimary={() => {
          if (!title.trim() || !brief.trim()) return;
          setBusy(true);
          void onSubmit({ title: title.trim(), brief: brief.trim() })
            .then((ok) => {
              if (ok) onClose();
            })
            .finally(() => setBusy(false));
        }}
      />
    </div>
  );
}

/** Only remove the single Host-owned header. Anything else is user text. */
export function matterBody(raw: string): string {
  const match = raw.match(/^---\r?\nid: [^\r\n]*\r?\nslug: [\s\S]*?\r?\n---(?:\r?\n|$)/);
  return match ? raw.slice(match[0].length).replace(/^\r?\n/, "") : raw;
}

function parseNoteDraft(raw?: string): { version: string; text: string } | null {
  if (!raw) return null;
  try {
    const d = JSON.parse(raw);
    return typeof d?.version === "string" && typeof d.text === "string" ? d : null;
  } catch {
    return null;
  }
}

function slugifyMatter(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return cleaned || `matter-${Math.random().toString(36).slice(2, 6)}`;
}

export interface CompanionMattersViewProps {
  companionRef?: CompanionRef | null;
}

export function CompanionMattersView({ companionRef }: CompanionMattersViewProps) {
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

  const { matters, createMatter, updateMatter, resolveMatter, archiveMatter, refresh } =
    useCompanionMatters(companionId);
  const { workers, startWorker, sendWorker, stopWorker, archiveWorker } = useCompanionWorkers(companionId);
  const { delegations, targets, replyDelegation, cancelDelegation } = useCompanionDelegations(companionId);
  const { openMatter, setView, openFile } = useCompanionActions();

  const selection = useUi((s) => (companionId ? s.matterPreview[companionId] : null));
  type Filter = "all" | "active" | "archived";
  const [preferredFilter, setPreferredFilter] = useState<Filter>("active");
  const requested = matters.find((m) => m.matterId === selection || m.slug === selection);
  // Deep links remain addressable even when the last filter would hide the target.
  const filterStatus =
    preferredFilter === "all" || !requested
      ? preferredFilter
      : requested.status === "archived" || requested.status === "resolved"
        ? "archived"
        : "active";
  const setFilterStatus = (next: Filter) => {
    if (filterStatus === next) return;
    setPreferredFilter(next);
    if (companionId && next !== "all")
      api.ui.getState().set((s) => ({ matterPreview: { ...s.matterPreview, [companionId]: null } }));
  };
  const [saving, setSaving] = useState<string | null>(null);
  const [workerReplyDrafts, setWorkerReplyDrafts] = useState<Record<string, string>>({});
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const visibleMatters = useMemo(() => {
    if (filterStatus === "all") return matters;
    if (filterStatus === "archived") return matters.filter((m) => m.status === "archived" || m.status === "resolved");
    return matters.filter((m) => m.status === "active" || m.status === "blocked");
  }, [filterStatus, matters]);

  const activeMatter =
    visibleMatters.find((m) => m.matterId === selection || m.slug === selection) ?? visibleMatters[0] ?? null;
  const matterFile = useCompanionFiles(companionId, activeMatter?.fileRelPath ?? "");
  const file = matterFile.result?.kind === "file" ? matterFile.result.file : null;
  const readable = !!file && file.text !== null && !file.truncated;
  const body = readable ? matterBody(file.text ?? "") : "";
  const noteKey =
    "companion-note:" +
    JSON.stringify([
      companion?.hostId,
      companion?.dataEpoch,
      companionId,
      activeMatter?.matterId,
      activeMatter?.fileRelPath,
    ]);
  const rawDraft = useUi((s) => s.drafts[noteKey]);
  const edit = parseNoteDraft(rawDraft);
  const conflict = !!edit && !!file && file.version !== edit.version;
  const setNote = (next: typeof edit) => {
    api.ui.getState().set((s) => {
      // A late acknowledgement must not erase newer edits in another view.
      if (s.drafts[noteKey] !== rawDraft) return {};
      const drafts = { ...s.drafts };
      if (next) drafts[noteKey] = JSON.stringify(next);
      else delete drafts[noteKey];
      return { drafts };
    });
  };
  const cancelEdit = async () => {
    if (
      edit &&
      edit.text !== body &&
      !(await api.overlays.confirm({
        title: t("file.reloadDiscardTitle"),
        body: t("file.reloadDiscardBody"),
        ok: t("file.reloadDiscardOk"),
        danger: true,
      }))
    )
      return;
    setNote(null);
  };
  const saveEdit = async () => {
    if (!activeMatter || saving || !edit || conflict || !readable) return;
    if (edit.text === body) {
      setNote(null);
      return;
    }
    setSaving(noteKey);
    setErrorMsg(null);
    try {
      const res = await updateMatter(activeMatter.matterId, { notes: edit.text, expectedVersion: edit.version });
      if (!res.error) setNote(null);
      else if (res.receipt?.error?.code !== "conflict") setErrorMsg(res.error);
      await matterFile.refresh();
    } finally {
      setSaving(null);
    }
  };

  const linkedWorkers = useMemo<CompanionWorkerSession[]>(() => {
    if (!activeMatter) return [];
    return workers.filter((w) => w.matterId === activeMatter.matterId && w.status !== "archived");
  }, [activeMatter, workers]);

  const linkedDelegations = useMemo<CompanionDelegation[]>(() => {
    if (!activeMatter) return [];
    return delegations.filter((d) => d.matterId === activeMatter.matterId);
  }, [activeMatter, delegations]);

  const linkedAgents = useMemo<Agent[]>(() => {
    if (!activeMatter) return [];
    const coordIds = new Set<string>();
    if (activeMatter.coordinationId) coordIds.add(activeMatter.coordinationId);
    for (const w of linkedWorkers) if (w.coordinationId) coordIds.add(w.coordinationId);
    for (const d of linkedDelegations) if (d.coordinationId) coordIds.add(d.coordinationId);
    const linkedIds = new Set(activeMatter.linkedAgentRefs.map((r) => r.agentId));
    const allAgents = Object.values(api.host.getState().agents ?? {}) as Agent[];
    return allAgents.filter((a) => linkedIds.has(a.id) || (a.coordinationId && coordIds.has(a.coordinationId)));
  }, [activeMatter, api.host, linkedDelegations, linkedWorkers]);

  const openCreateMatterDialog = () => {
    api.overlays.dialog(
      (close) => (
        <CreateMatterDialog
          onClose={close}
          onSubmit={async ({ title, notes }) => {
            if (!companionId) return false;
            const res = await createMatter({
              title,
              slug: slugifyMatter(title),
              ...(notes ? { notes } : {}),
            });
            if (res.error) {
              setErrorMsg(res.error);
              return false;
            }
            await refresh();
            return true;
          }}
        />
      ),
      { title: t("companion.matters.newTitle"), cls: "wiz" },
    );
  };

  const openStartWorkerDialog = () => {
    if (!activeMatter || !companionId) return;
    api.overlays.dialog(
      (close) => (
        <StartWorkerDialog
          onClose={close}
          onSubmit={async ({ title, brief }) => {
            const res = await startWorker({
              matterId: activeMatter.matterId,
              title,
              brief,
            });
            if (res.error) {
              setErrorMsg(res.error);
              return false;
            }
            return true;
          }}
        />
      ),
      { title: t("companion.worker.start"), cls: "wiz" },
    );
  };

  const openStartDelegationDialog = () => {
    if (!activeMatter || !companionId) return;
    openCompanionDelegationWizard(api, {
      companionId,
      matterId: activeMatter.matterId,
      initialTitle: activeMatter.title,
    });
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
              <Icon name="goal" cls="xs" />
              <span>{companion.name}</span>
            </div>
            <h1>{t("companion.matters")}</h1>
          </div>
          <div className="companion-page-head-acts">
            <div className="seg">
              <button type="button" aria-pressed={filterStatus === "active"} onClick={() => setFilterStatus("active")}>
                {t("companion.matter.status.active")}
              </button>
              <button
                type="button"
                aria-pressed={filterStatus === "archived"}
                onClick={() => setFilterStatus("archived")}
              >
                {t("companion.matters.archived")}
              </button>
              <button type="button" aria-pressed={filterStatus === "all"} onClick={() => setFilterStatus("all")}>
                {t("companion.studio.cat.all")}
              </button>
            </div>
            <button type="button" className="btn primary sm" onClick={openCreateMatterDialog}>
              <Icon name="plus" cls="xs" />
              <span>{t("companion.matters.new")}</span>
            </button>
          </div>
        </header>

        {errorMsg ? (
          <div className="notice err">
            <span>{errorMsg}</span>
            <button type="button" className="btn xs ghost" onClick={() => setErrorMsg(null)}>
              {t("common.close")}
            </button>
          </div>
        ) : null}

        {visibleMatters.length === 0 ? (
          <EmptyState
            surface="stage"
            scene="companion"
            title={t("companion.noMatters")}
            body={t("companion.matters.emptyLead")}
            actions={
              <button type="button" className="btn sm primary" onClick={openCreateMatterDialog}>
                <Icon name="plus" cls="xs" />
                <span>{t("companion.matters.create")}</span>
              </button>
            }
          />
        ) : (
          <div className="companion-matters-layout">
            <div className="companion-matter-list" role="listbox" aria-label={t("companion.matters")}>
              {visibleMatters.map((matter) => (
                <button
                  key={matter.matterId}
                  type="button"
                  className="companion-matter-item"
                  aria-current={activeMatter?.matterId === matter.matterId ? "true" : undefined}
                  onClick={() => {
                    api.ui.getState().set((s) => ({
                      matterPreview: { ...s.matterPreview, [companion.companionId]: matter.matterId },
                    }));
                  }}
                >
                  <div className="companion-matter-item-head">
                    <CompanionWorkAvatar companion={companion} status={matter.status} />
                    <b>{matter.title}</b>
                    <span className={`tag${matter.status === "blocked" ? " att" : ""}`}>
                      {t(`companion.matter.status.${matter.status}`)}
                    </span>
                  </div>
                  <span className="muted mono" style={{ fontSize: "var(--text-caption)" }}>
                    {matter.fileRelPath}
                  </span>
                </button>
              ))}
            </div>

            {activeMatter ? (
              <div className="companion-matter-detail">
                <section className="companion-card">
                  <div className="companion-section-head">
                    <div>
                      <h2>{activeMatter.title}</h2>
                      <div className="muted mono" style={{ fontSize: "var(--text-caption)" }}>
                        /{activeMatter.slug}
                      </div>
                    </div>
                    <div className="companion-page-head-acts">
                      <button
                        type="button"
                        className="btn sm primary"
                        onClick={() => {
                          openMatter(activeMatter.slug, companion.companionId);
                          setView("talk");
                        }}
                      >
                        <Icon name="comment" cls="xs" />
                        <span>{t("companion.talk")}</span>
                      </button>
                      {activeMatter.coordinationId ? (
                        <button
                          type="button"
                          className="btn sm"
                          onClick={() => {
                            if (activeMatter.coordinationId) {
                              api.openTab(graphKey(activeMatter.coordinationId), { dest: "companion", beside: true });
                            }
                          }}
                        >
                          <Icon name="tree" cls="xs" />
                          <span>{t("companion.matter.openGraph")}</span>
                        </button>
                      ) : null}
                      {activeMatter.status === "active" || activeMatter.status === "blocked" ? (
                        <button
                          type="button"
                          className="btn sm"
                          onClick={() => void resolveMatter(activeMatter.matterId)}
                        >
                          <Icon name="check" cls="xs" />
                          <span>{t("companion.matter.resolve")}</span>
                        </button>
                      ) : null}
                      {activeMatter.status !== "archived" ? (
                        <button
                          type="button"
                          className="btn sm ghost"
                          onClick={() => void archiveMatter(activeMatter.matterId)}
                        >
                          <Icon name="archive" cls="xs" />
                          <span>{t("companion.matters.archive")}</span>
                        </button>
                      ) : null}
                    </div>
                  </div>

                  <div className="companion-section-head">
                    <span className="muted mono" style={{ fontSize: "var(--text-caption)" }}>
                      {activeMatter.fileRelPath}
                    </span>
                    <div className="companion-page-head-acts">
                      {activeMatter.fileRelPath ? (
                        <button
                          type="button"
                          className="btn xs ghost"
                          onClick={() => openFile(activeMatter.fileRelPath, { companionId: companion.companionId })}
                        >
                          <Icon name="file" cls="xs" />
                          <span>MATTER.md</span>
                        </button>
                      ) : null}
                      {!edit && readable ? (
                        <button
                          type="button"
                          className="btn xs ghost"
                          onClick={() => setNote({ version: file.version, text: body })}
                        >
                          <Icon name="edit" cls="xs" />
                          <span>{t("common.edit")}</span>
                        </button>
                      ) : null}
                    </div>
                  </div>
                  {matterFile.error || (matterFile.result && !readable) ? (
                    <div className="notice err">
                      {matterFile.error || t("file.error")}{" "}
                      <button type="button" className="btn xs" onClick={() => void matterFile.refresh()}>
                        {t("common.retry")}
                      </button>
                    </div>
                  ) : null}
                  {edit ? (
                    <div className="companion-note-editor">
                      {conflict ? (
                        <div className="notice err" role="alert">
                          <span>{t("matter.editConflict")}</span>
                          {readable ? (
                            <button
                              className="btn xs"
                              type="button"
                              onClick={() => setNote({ version: file.version, text: edit.text })}
                            >
                              {t("matter.keepEditing")}
                            </button>
                          ) : null}
                        </div>
                      ) : null}
                      <textarea
                        aria-label={activeMatter.title}
                        className="input mono"
                        rows={8}
                        maxLength={64000}
                        value={edit.text}
                        disabled={saving === noteKey}
                        onChange={(e) => setNote({ ...edit, text: e.target.value })}
                      />
                      <div className="companion-page-head-acts">
                        <button
                          type="button"
                          className="btn sm"
                          disabled={saving === noteKey}
                          onClick={() => void cancelEdit()}
                        >
                          {t("common.cancel")}
                        </button>
                        <button
                          type="button"
                          className="btn sm primary"
                          disabled={!!saving || conflict || !readable || !conn.online}
                          onClick={() => void saveEdit()}
                        >
                          {t("common.save")}
                        </button>
                      </div>
                    </div>
                  ) : null}
                  {readable && (!edit || conflict) ? (
                    <div className="companion-matter-md-box prose-a">
                      <Markdown text={body || `# ${activeMatter.title}`} />
                    </div>
                  ) : !edit && !matterFile.error && !matterFile.result ? (
                    <SurfacePending variant="lines" labelKey="file.loading" />
                  ) : null}
                </section>

                <section className="companion-card">
                  <div className="companion-section-head">
                    <h3>{t("companion.inspector.workers")}</h3>
                    <button type="button" className="btn sm" onClick={openStartWorkerDialog}>
                      <Icon name="plus" cls="xs" />
                      <span>{t("companion.worker.start")}</span>
                    </button>
                  </div>
                  {linkedWorkers.length === 0 ? (
                    <div className="empty-note">{t("companion.inspector.emptyRadar")}</div>
                  ) : (
                    <div className="companion-linked-grid">
                      {linkedWorkers.map((w) => {
                        const draft = workerReplyDrafts[w.workerId] ?? "";
                        return (
                          <div key={w.workerId} className="companion-linked-card">
                            <div className="companion-matter-item-head">
                              <CompanionWorkAvatar companion={companion} status={workerDisplayStatus(w)} />
                              <b>{w.title}</b>
                              <span
                                className={`tag${w.status === "running" ? " run" : w.status === "failed" ? " err" : ""}`}
                              >
                                {t(`companion.worker.status.${workerDisplayStatus(w)}`)}
                              </span>
                            </div>
                            <span className="muted mono" style={{ fontSize: "var(--text-caption)" }}>
                              {w.executor} · {w.scratchRelDir}
                            </span>
                            {w.workspaceRef ? (
                              <span className="tag">
                                {t("companion.worker.readonlyWorkspace")}:{" "}
                                {w.workspaceRef.branch ?? w.workspaceRef.path ?? w.workspaceRef.workspaceId}
                              </span>
                            ) : null}
                            {w.reportSummary || w.latestProgress ? (
                              <span style={{ fontSize: "var(--text-caption)" }}>
                                {w.reportSummary ?? w.latestProgress}
                              </span>
                            ) : null}
                            <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginTop: 4 }}>
                              {w.coordinationId ? (
                                <button
                                  type="button"
                                  className="btn xs ghost"
                                  onClick={() => {
                                    if (w.coordinationId) {
                                      api.openTab(graphKey(w.coordinationId), { dest: "companion", beside: true });
                                    }
                                  }}
                                >
                                  {t("companion.matter.openGraph")}
                                </button>
                              ) : null}
                              {w.status === "running" || w.status === "queued" ? (
                                <button
                                  type="button"
                                  className="btn xs danger ghost"
                                  onClick={() => void stopWorker(w.workerId)}
                                >
                                  {t("companion.worker.stop")}
                                </button>
                              ) : (
                                <button
                                  type="button"
                                  className="btn xs ghost"
                                  onClick={() => void archiveWorker(w.workerId)}
                                >
                                  {t("companion.worker.archive")}
                                </button>
                              )}
                            </div>
                            {w.status === "running" ? (
                              <div style={{ display: "flex", gap: 6, marginTop: 4 }}>
                                <input
                                  className="input"
                                  style={{ height: 30, fontSize: "var(--text-caption)" }}
                                  placeholder={t("companion.worker.send")}
                                  value={draft}
                                  onChange={(e) =>
                                    setWorkerReplyDrafts((prev) => ({ ...prev, [w.workerId]: e.target.value }))
                                  }
                                />
                                <button
                                  type="button"
                                  className="btn xs primary"
                                  disabled={!draft.trim()}
                                  onClick={() => {
                                    void sendWorker(w.workerId, draft.trim()).then((r) => {
                                      if (!r.error) {
                                        setWorkerReplyDrafts((prev) => ({ ...prev, [w.workerId]: "" }));
                                      }
                                    });
                                  }}
                                >
                                  {t("companion.worker.send")}
                                </button>
                              </div>
                            ) : null}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </section>

                <section className="companion-card">
                  <div className="companion-section-head">
                    <h3>{t("companion.inspector.delegations")}</h3>
                    <button type="button" className="btn sm" onClick={openStartDelegationDialog}>
                      <Icon name="plus" cls="xs" />
                      <span>{t("companion.delegate.start")}</span>
                    </button>
                  </div>
                  {linkedDelegations.length === 0 ? (
                    <div className="empty-note">{t("companion.inspector.emptyRadar")}</div>
                  ) : (
                    <div className="companion-linked-grid">
                      {linkedDelegations.map((del) => (
                        <CompanionDelegationCard
                          key={del.delegationId}
                          delegation={del}
                          currentCompanionId={companion.companionId}
                          currentHostId={companion.hostId}
                          targets={targets}
                          variant="stream"
                          onReply={replyDelegation}
                          onCancel={cancelDelegation}
                          onOpenArtifact={(relPath) => openFile(relPath, { companionId: companion.companionId })}
                        />
                      ))}
                    </div>
                  )}
                </section>

                {linkedAgents.length > 0 ? (
                  <section className="companion-card">
                    <div className="companion-section-head">
                      <h3>{t("companion.cfg.src.agents")}</h3>
                    </div>
                    <div className="companion-linked-grid">
                      {linkedAgents.map((agent) => (
                        <button
                          key={agent.id}
                          type="button"
                          className="companion-linked-card"
                          style={{ textAlign: "left" }}
                          onClick={() => api.openTab(agentKey(agent.id), { dest: "companion", beside: true })}
                        >
                          <div className="companion-matter-item-head">
                            <b>{agent.title}</b>
                            <span className="tag">{agent.state}</span>
                          </div>
                          <span className="muted mono" style={{ fontSize: "var(--text-caption)" }}>
                            {agent.executor}
                          </span>
                        </button>
                      ))}
                    </div>
                  </section>
                ) : null}
              </div>
            ) : null}
          </div>
        )}
      </div>
    </div>
  );
}
