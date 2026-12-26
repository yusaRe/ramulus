import { newCommandId } from "@ramulus/client";
import {
  COMPANION_ROLE_SKILL_SLUGS,
  countEnabledBuiltinSkills,
  isBuiltinSkillEnabled,
  type LibraryEntry,
  LibraryResource,
  normalizeBuiltinSkillsPolicy,
  type ProfilePackage,
  type SkillPackage,
  type SkillUpdateReport,
  type SuitePackage,
  toggleAllBuiltinSkillsInPolicy,
  toggleBuiltinSkillInPolicy,
} from "@ramulus/core";
import { useEffect, useMemo, useRef, useState } from "react";
import { useDeviceAccess } from "../../device-management/access.ts";
import { openManagement } from "../../device-management/DevicePanel.tsx";
import { useHostStore, useHostTree } from "../../host.tsx";
import { useT } from "../../i18n.tsx";
import { Icon } from "../../icons.tsx";
import { useHostResource } from "../../model/use-host-resource.ts";
import { copyClientText } from "../../platform-io.ts";
import { useShell } from "../../shell/context.ts";
import { useUi } from "../../state/ui-store.ts";
import { Disclosure } from "../../ui/Disclosure.tsx";
import { useDialogDismiss, useOverlays } from "../../ui/overlays.tsx";
import { WizardToggleList, WizardToggleRow } from "../../ui/Wizard.tsx";
import { localizeBuiltinSkillMeta } from "./builtin-l10n.ts";
import { useInitialTargets } from "./InitialTargets.tsx";
import { extractSkillEmoji, LibraryItemIcon } from "./LibraryItemIcon.tsx";
import { SkillFilesModal, SkillMarkdownDocument } from "./SkillFilesModal.tsx";
import { estimateTokens, LibraryError, promptPathDialog, useLibraryMutation, useLibrarySettings } from "./shared.tsx";

export function SkillUpdatesStrip({ report, onRefresh }: { report: SkillUpdateReport | null; onRefresh: () => void }) {
  const t = useT();
  const api = useShell();
  const host = useHostStore();
  const overlays = useOverlays();
  const library = useHostTree((s) => s.library);
  const mutation = useLibraryMutation(null);
  const [replaceMap, setReplaceMap] = useState<Record<string, boolean>>({});
  const [dismissed, setDismissed] = useState<Set<string>>(() => new Set());
  const [busyId, setBusyId] = useState<string | null>(null);

  if (!report) return null;
  const updatable = report.items.filter((i) => i.hasUpdate && !dismissed.has(`up:${i.entryId}`));
  const removed = report.items.filter((i) => i.removedUpstream && !dismissed.has(`rm:${i.entryId}`));
  const discoveredNew = report.discoveredNew.filter((d) => !dismissed.has(`new:${d.repo}:${d.subpath}`));
  if (updatable.length === 0 && removed.length === 0 && discoveredNew.length === 0) return null;

  const dismissKey = (key: string) => {
    setDismissed((prev) => {
      const next = new Set(prev);
      next.add(key);
      return next;
    });
  };

  return (
    <div className="lib-updates-strip">
      {updatable.map((item) => {
        const replaceChecked = Boolean(replaceMap[item.entryId]);
        return (
          <div key={item.entryId} className="lib-update-row">
            <LibraryItemIcon kind="skill" name={item.name} repo={item.repo} size={32} />
            <div className="library-entry-copy lib-update-copy">
              <strong>
                <span className="mono">{item.name}</span>
                <span className="orch-pill is-run lib-inline-pill">{t("library.skill.updateAvailable")}</span>
                {item.locallyModified ? (
                  <span className="orch-pill is-warn lib-inline-pill">{t("library.skill.localModified")}</span>
                ) : null}
              </strong>
              <small className="mono">
                {item.repo} · {item.currentCommit?.slice(0, 7) ?? "?"} → {item.latestCommit?.slice(0, 7) ?? "HEAD"}
              </small>
            </div>
            <div className="acts">
              {item.locallyModified ? (
                <button
                  type="button"
                  role="switch"
                  aria-checked={replaceChecked}
                  className={`lib-toggle-pill${replaceChecked ? " is-on" : ""}`}
                  onClick={() => setReplaceMap((m) => ({ ...m, [item.entryId]: !replaceChecked }))}
                >
                  <span className={`switch${replaceChecked ? " on" : ""}`} aria-hidden="true" />
                  <span>{t("library.skill.replaceEdits")}</span>
                </button>
              ) : null}
              <button
                type="button"
                className="btn xs primary"
                disabled={busyId !== null || (item.locallyModified && !replaceChecked)}
                onClick={async () => {
                  if (!host.client.librarySkillsUpdate) return;
                  setBusyId(item.entryId);
                  try {
                    await host.client.librarySkillsUpdate(item.entryId, {
                      replaceEdits: replaceChecked,
                    });
                    api.overlays.toast(t("library.skill.updatedToast", { name: item.name }), { kind: "ok" });
                    onRefresh();
                  } catch (err) {
                    api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
                  } finally {
                    setBusyId(null);
                  }
                }}
              >
                {busyId === item.entryId ? <span className="spin" /> : <Icon name="download" cls="xs" />}
                <span>{t("library.skill.update")}</span>
              </button>
            </div>
          </div>
        );
      })}

      {removed.map((item) => {
        const matchedEntry = library.find((e) => e.id === item.entryId);
        return (
          <div key={`rm:${item.entryId}`} className="lib-update-row">
            <LibraryItemIcon kind="skill" name={item.name} repo={item.repo} size={32} />
            <div className="library-entry-copy lib-update-copy">
              <strong>
                <span className="mono">{item.name}</span>
                <span className="orch-pill is-warn lib-inline-pill">{t("library.skill.removedUpstream")}</span>
              </strong>
              <small className="mono">{item.repo}</small>
            </div>
            <div className="acts">
              {matchedEntry ? (
                <button
                  type="button"
                  className="btn xs ghost"
                  disabled={busyId !== null || mutation.locked}
                  onClick={async () => {
                    if (!(await overlays.confirm({ title: t("library.remove"), body: item.name, danger: true }))) {
                      return;
                    }
                    setBusyId(`rm:${item.entryId}`);
                    try {
                      const ok = await mutation.perform({
                        type: "library.remove",
                        commandId: newCommandId(),
                        entryId: matchedEntry.id,
                        revision: matchedEntry.revision,
                      });
                      if (ok) onRefresh();
                    } finally {
                      setBusyId(null);
                    }
                  }}
                >
                  {busyId === `rm:${item.entryId}` ? <span className="spin" /> : <Icon name="trash" cls="xs" />}
                  <span>{t("library.remove")}</span>
                </button>
              ) : null}
              <button
                type="button"
                className="ibtn sm"
                aria-label={t("common.close")}
                onClick={() => dismissKey(`rm:${item.entryId}`)}
              >
                <Icon name="x" cls="xs" />
              </button>
            </div>
          </div>
        );
      })}

      {discoveredNew.length > 1 && host.client.librarySkillsInstall ? (
        <div className="lib-update-row">
          <div className="library-entry-copy lib-update-copy">
            <strong>
              <span>{t("library.skill.discoveredSibling")}</span>
              <span className="orch-pill is-muted lib-inline-pill num">{discoveredNew.length}</span>
            </strong>
          </div>
          <button
            type="button"
            className="btn xs lib-soft-btn"
            disabled={busyId !== null}
            onClick={async () => {
              if (!host.client.librarySkillsInstall) return;
              setBusyId("siblings:all");
              try {
                const bySource = new Map<string, string[]>();
                for (const d of discoveredNew) {
                  const src = `${d.repo}@${d.ref}`;
                  const list = bySource.get(src) ?? [];
                  list.push(d.subpath);
                  bySource.set(src, list);
                }
                let installedCount = 0;
                for (const [source, subpaths] of bySource) {
                  const res = await host.client.librarySkillsInstall({ source, subpaths });
                  installedCount += res.installed.length;
                }
                if (installedCount > 0) {
                  api.overlays.toast(t("library.skill.siblingsImported", { count: installedCount }), { kind: "ok" });
                }
                onRefresh();
              } catch (err) {
                api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
              } finally {
                setBusyId(null);
              }
            }}
          >
            {busyId === "siblings:all" ? <span className="spin" /> : <Icon name="importData" cls="xs" />}
            <span>{t("library.skill.importAllSiblings", { count: discoveredNew.length })}</span>
          </button>
        </div>
      ) : null}

      {discoveredNew.map((d) => (
        <div key={`${d.repo}:${d.subpath}`} className="lib-update-row">
          <LibraryItemIcon kind="skill" name={d.name} repo={d.repo} size={32} />
          <div className="library-entry-copy lib-update-copy">
            <strong>
              <span className="mono">{d.name}</span>
              <span className="orch-pill is-muted lib-inline-pill">{t("library.skill.discoveredSibling")}</span>
            </strong>
            <small className="mono">
              {d.repo}/{d.subpath}
            </small>
          </div>
          <div className="acts">
            <button
              type="button"
              className="btn xs lib-soft-btn"
              disabled={busyId !== null}
              onClick={async () => {
                if (!host.client.librarySkillsInstall) return;
                const key = `${d.repo}:${d.subpath}`;
                setBusyId(key);
                try {
                  await host.client.librarySkillsInstall({
                    source: `${d.repo}@${d.ref}`,
                    subpaths: [d.subpath],
                  });
                  api.overlays.toast(t("library.skill.installedToast", { name: d.name }), { kind: "ok" });
                  onRefresh();
                } catch (err) {
                  api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
                } finally {
                  setBusyId(null);
                }
              }}
            >
              {busyId === `${d.repo}:${d.subpath}` ? <span className="spin" /> : <Icon name="importData" cls="xs" />}
              <span>{t("library.found.bringIn")}</span>
            </button>
            <button
              type="button"
              className="ibtn sm"
              aria-label={t("common.close")}
              onClick={() => dismissKey(`new:${d.repo}:${d.subpath}`)}
            >
              <Icon name="x" cls="xs" />
            </button>
          </div>
        </div>
      ))}
    </div>
  );
}

let nextSkillRefRowId = 0;
function makeSkillRefRowId(): string {
  nextSkillRefRowId += 1;
  return `skill-ref-${nextSkillRefRowId}`;
}

export function SkillEditorModal({ entry, close }: { entry?: LibraryEntry | undefined; close: () => void }) {
  const t = useT();
  const api = useShell();
  const host = useHostStore();
  const overlays = useOverlays();
  const initial = useInitialTargets({ kind: "skill" });
  const mutation = useLibraryMutation(initial.workspaceId);
  const existing = entry?.resource.kind === "skill" ? entry.resource : null;

  const initialRefs = useMemo(
    () =>
      Object.entries(existing?.references ?? {}).map(([path, body]) => ({
        id: makeSkillRefRowId(),
        path,
        text: body,
      })),
    [existing],
  );

  const [name, setName] = useState(existing?.name ?? "");
  const [description, setDescription] = useState(existing?.description ?? "");
  const [text, setText] = useState(existing?.text ?? "");
  const [refs, setRefs] = useState<Array<{ id: string; path: string; text: string }>>(initialRefs);
  const [activeFileId, setActiveFileId] = useState<string>("SKILL.md");
  const [contentView, setContentView] = useState<"edit" | "preview">("edit");
  const [routerPolicy, setRouterPolicy] = useState<"routed" | "direct">(existing?.routerPolicy ?? "routed");
  const [disableModelInvocation, setDisableModelInvocation] = useState(Boolean(existing?.disableModelInvocation));
  const [argumentHint, setArgumentHint] = useState(existing?.argumentHint ?? "");
  const [note, setNote] = useState(entry?.note ?? "");
  const [localOnly, setLocalOnly] = useState(Boolean(entry?.localOnly));
  const [offHere, setOffHere] = useState(Boolean(entry?.offHere));
  const [validation, setValidation] = useState<string | null>(null);

  const activeRef = useMemo(
    () => (activeFileId === "SKILL.md" ? null : (refs.find((r) => r.id === activeFileId) ?? null)),
    [activeFileId, refs],
  );

  const activeContent = activeFileId === "SKILL.md" ? text : (activeRef?.text ?? "");
  const activeIsMarkdown = activeFileId === "SKILL.md" || (activeRef?.path.toLowerCase().endsWith(".md") ?? false);

  const setActiveContent = (val: string) => {
    if (activeFileId === "SKILL.md") setText(val);
    else {
      setRefs((prev) => prev.map((r) => (r.id === activeFileId ? { ...r, text: val } : r)));
    }
  };

  const isDirty = useMemo(() => {
    if (
      name !== (existing?.name ?? "") ||
      description !== (existing?.description ?? "") ||
      text !== (existing?.text ?? "") ||
      routerPolicy !== (existing?.routerPolicy ?? "routed") ||
      disableModelInvocation !== Boolean(existing?.disableModelInvocation) ||
      argumentHint !== (existing?.argumentHint ?? "") ||
      note !== (entry?.note ?? "") ||
      localOnly !== Boolean(entry?.localOnly) ||
      offHere !== Boolean(entry?.offHere)
    ) {
      return true;
    }
    if (refs.length !== initialRefs.length) return true;
    for (let i = 0; i < refs.length; i++) {
      if (refs[i]?.path !== initialRefs[i]?.path || refs[i]?.text !== initialRefs[i]?.text) return true;
    }
    return false;
  }, [
    argumentHint,
    description,
    disableModelInvocation,
    entry,
    existing,
    initialRefs,
    localOnly,
    name,
    note,
    offHere,
    refs,
    routerPolicy,
    text,
  ]);

  const [leaving, setLeaving] = useState(false);
  const dismiss = () => {
    if (mutation.busy) return true;
    if (isDirty) {
      setLeaving(!leaving);
      return true;
    }
    return false;
  };
  useDialogDismiss(dismiss);
  const totalTokens = useMemo(
    () => estimateTokens(text) + refs.reduce((sum, r) => sum + estimateTokens(r.text), 0),
    [text, refs],
  );

  const submit = async () => {
    const references: Record<string, string> = {};
    for (const r of refs) {
      const p = r.path.trim();
      if (p && r.text.trim()) references[p] = r.text;
    }
    const parsed = LibraryResource.safeParse({
      kind: "skill",
      name: name.trim(),
      description: description.trim(),
      text,
      ...(Object.keys(references).length ? { references } : {}),
      ...(routerPolicy !== "routed" ? { routerPolicy } : {}),
      ...(disableModelInvocation ? { disableModelInvocation: true } : {}),
      ...(argumentHint.trim() ? { argumentHint: argumentHint.trim() } : {}),
      ...(existing?.version ? { version: existing.version } : {}),
      ...(existing?.linkedDir ? { linkedDir: existing.linkedDir } : {}),
      ...(existing?.hasCode ? { hasCode: true } : {}),
      ...(existing?.assetFiles?.length ? { assetFiles: existing.assetFiles } : {}),
    });
    if (!parsed.success) {
      setValidation(t("library.invalid.skill"));
      return;
    }
    if (!entry && initial.invalid) return;
    setValidation(null);
    const commandId = newCommandId();
    const saved = await mutation.perform(
      entry
        ? {
            type: "library.update",
            commandId,
            entryId: entry.id,
            revision: entry.revision,
            resource: parsed.data,
            note: note.trim() || null,
            localOnly,
            offHere,
          }
        : {
            type: "library.add",
            commandId,
            targets: initial.targets,
            resource: parsed.data,
            ...(note.trim() ? { note: note.trim() } : {}),
            ...(localOnly ? { localOnly: true } : {}),
            ...(offHere ? { offHere: true } : {}),
          },
    );
    if (saved) close();
  };

  const exportPkg = async () => {
    if (!entry || !host.client.libraryPackageExport) return;
    const outDir = await promptPathDialog(overlays, {
      title: t("library.skill.exportPkg"),
      label: t("library.skill.exportDirLabel"),
      defaultValue: `/tmp/${entry.resource.name}`,
      okLabel: t("library.skill.exportPkg"),
      cancelLabel: t("common.cancel"),
      onPickFolder: api.platform.pickFolder,
    });
    if (!outDir) return;
    try {
      const res = await host.client.libraryPackageExport(entry.id, outDir);
      api.overlays.toast(t("library.skill.exportedToast", { path: res.path }), { kind: "ok" });
    } catch (err) {
      api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
    }
  };

  const openManageAllFiles = async () => {
    if (!entry) return;
    if (isDirty) {
      const ok = await overlays.confirm({
        title: t("library.editor.unsavedTitle"),
        body: t("library.editor.unsavedBody"),
        ok: t("library.editor.discard"),
        danger: true,
      });
      if (!ok) return;
    }
    close();
    overlays.dialog((closeFiles) => <SkillFilesModal entry={entry} close={closeFiles} />, {
      title: t("library.skill.filesTitle", { name: entry.resource.name }),
      cls: "wide library-editor-dialog lib-files-dialog",
    });
  };

  return (
    <form
      className="library-editor"
      onKeyDown={(e) => {
        if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
          e.preventDefault();
          if (!mutation.locked) void submit();
        }
      }}
      onSubmit={(e) => {
        e.preventDefault();
        if (!mutation.locked) void submit();
      }}
    >
      <div className="library-editor-body">
        <fieldset disabled={mutation.locked}>
          <div className="lib-form-grid-2">
            <label className="field">
              <span className="lbl">{t("common.name")}</span>
              <input
                className="input mono"
                required
                maxLength={64}
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
              <span className="help">{t("library.nameHelp")}</span>
            </label>
            <label className="field">
              <span className="lbl">{t("library.description")}</span>
              <input
                className="input"
                required
                maxLength={1024}
                value={description}
                onChange={(e) => setDescription(e.target.value)}
              />
            </label>
          </div>

          {!entry && initial.field(mutation.locked)}
          <div className="lib-multifile-editor">
            <div className="lib-multifile-tree">
              <div className={`lib-file-tab-row${activeFileId === "SKILL.md" ? " is-active" : ""}`}>
                <button
                  type="button"
                  className={`lib-file-tab${activeFileId === "SKILL.md" ? " is-active" : ""}`}
                  onClick={() => setActiveFileId("SKILL.md")}
                >
                  <Icon name="sparkles" cls="xs" />
                  <span className="mono ell">SKILL.md</span>
                </button>
              </div>
              {refs.map((r) => {
                const isActive = activeFileId === r.id;
                return (
                  <div key={r.id} className={`lib-file-tab-row${isActive ? " is-active" : ""}`}>
                    <button
                      type="button"
                      className={`lib-file-tab${isActive ? " is-active" : ""}`}
                      onClick={() => setActiveFileId(r.id)}
                    >
                      <Icon name="file" cls="xs" />
                      <span className="mono ell">{r.path}</span>
                    </button>
                    <button
                      type="button"
                      className="ibtn sm"
                      aria-label={t("common.delete")}
                      onClick={() => {
                        setRefs((prev) => prev.filter((item) => item.id !== r.id));
                        if (activeFileId === r.id) setActiveFileId("SKILL.md");
                      }}
                    >
                      <Icon name="x" cls="xs" />
                    </button>
                  </div>
                );
              })}
              <button
                type="button"
                className="btn xs ghost"
                onClick={() => {
                  const id = makeSkillRefRowId();
                  const nextName = `guide-${refs.length + 1}.md`;
                  setRefs((prev) => [...prev, { id, path: nextName, text: `# ${nextName}\n\n` }]);
                  setActiveFileId(id);
                  setContentView("edit");
                }}
              >
                <Icon name="plus" cls="xs" />
                <span>{t("library.addReference")}</span>
              </button>
            </div>

            <div className="lib-multifile-pane">
              <div className="lib-subhead">
                {activeFileId === "SKILL.md" ? (
                  <div className="lib-subhead-title">
                    <strong className="mono">SKILL.md</strong>
                    {isDirty ? <span className="lib-unsaved-badge">{t("library.editor.unsavedBadge")}</span> : null}
                  </div>
                ) : activeRef ? (
                  <div className="lib-ref-path-wrap">
                    <span className="dim mono lib-ref-prefix">references/</span>
                    <input
                      className="input sm mono"
                      aria-label={t("library.references")}
                      value={activeRef.path}
                      onChange={(e) => {
                        const nextPath = e.target.value;
                        setRefs((prev) => prev.map((r) => (r.id === activeRef.id ? { ...r, path: nextPath } : r)));
                      }}
                    />
                  </div>
                ) : null}
                <div className="acts">
                  <span className="orch-pill is-muted num">{t("library.tokens", { count: totalTokens })}</span>
                  {activeIsMarkdown ? (
                    <div className="lib-seg" role="tablist">
                      <button
                        type="button"
                        role="tab"
                        aria-selected={contentView === "edit"}
                        className={`lib-seg-btn${contentView === "edit" ? " is-active" : ""}`}
                        onClick={() => setContentView("edit")}
                      >
                        {t("library.editor.source")}
                      </button>
                      <button
                        type="button"
                        role="tab"
                        aria-selected={contentView === "preview"}
                        className={`lib-seg-btn${contentView === "preview" ? " is-active" : ""}`}
                        onClick={() => setContentView("preview")}
                      >
                        {t("library.editor.preview")}
                      </button>
                    </div>
                  ) : null}
                </div>
              </div>
              {activeIsMarkdown && contentView === "preview" ? (
                <SkillMarkdownDocument text={activeContent} className="lib-editor-preview" />
              ) : (
                <textarea
                  className="input mono"
                  rows={12}
                  maxLength={32_768}
                  required={activeFileId === "SKILL.md"}
                  value={activeContent}
                  onChange={(e) => setActiveContent(e.target.value)}
                />
              )}
            </div>
          </div>

          <Disclosure variant="section" className="library-hook-options" summary={t("library.hook.options")}>
            <div className="lib-form-grid-2">
              <div className="field">
                <span className="lbl">{t("library.skill.routerPolicy")}</span>
                <div className="lib-seg">
                  <button
                    type="button"
                    aria-pressed={routerPolicy === "routed"}
                    className={`lib-seg-btn${routerPolicy === "routed" ? " is-active" : ""}`}
                    onClick={() => setRouterPolicy("routed")}
                  >
                    {t("library.skill.policyRouted")}
                  </button>
                  <button
                    type="button"
                    aria-pressed={routerPolicy === "direct"}
                    className={`lib-seg-btn${routerPolicy === "direct" ? " is-active" : ""}`}
                    onClick={() => setRouterPolicy("direct")}
                  >
                    {t("library.skill.policyDirect")}
                  </button>
                </div>
                <span className="help">{t("library.skill.routerDesc")}</span>
              </div>
              <label className="field">
                <span className="lbl">{t("library.skill.argumentHint")}</span>
                <input
                  className="input mono"
                  maxLength={120}
                  value={argumentHint}
                  onChange={(e) => setArgumentHint(e.target.value)}
                />
              </label>
            </div>
            <label className="field">
              <span className="lbl">{t("library.note")}</span>
              <input className="input" maxLength={240} value={note} onChange={(e) => setNote(e.target.value)} />
            </label>
            <WizardToggleList cls="lib-editor-toggles">
              <WizardToggleRow
                title={t("library.skill.disableModelInv")}
                checked={disableModelInvocation}
                disabled={mutation.locked}
                onChange={setDisableModelInvocation}
              />
              <WizardToggleRow
                title={t("library.wysiwyg.localOnly")}
                description={t("library.wysiwyg.localOnlyDesc")}
                checked={localOnly}
                disabled={mutation.locked}
                onChange={setLocalOnly}
              />
              <WizardToggleRow
                title={t("library.wysiwyg.offHereToggle")}
                checked={offHere}
                disabled={mutation.locked}
                onChange={setOffHere}
              />
            </WizardToggleList>
          </Disclosure>
        </fieldset>

        {validation ? <div className="notice err">{validation}</div> : null}
        <LibraryError mutation={mutation} done={close} />
      </div>

      <div className="dlg-f lr-actions">
        {leaving ? (
          <>
            <span role="alert">{t("library.editor.unsavedTitle")}</span>
            <button type="button" className="btn" onClick={() => setLeaving(false)}>
              {t("library.reader.continue")}
            </button>
            <button type="button" className="btn danger" disabled={mutation.busy} onClick={close}>
              {t("library.editor.discard")}
            </button>
          </>
        ) : (
          <>
            {entry ? (
              <>
                <button
                  type="button"
                  className="btn ghost"
                  disabled={mutation.locked}
                  onClick={async () => {
                    if (
                      !(await overlays.confirm({ title: t("library.remove"), body: entry.resource.name, danger: true }))
                    )
                      return;
                    if (
                      await mutation.perform({
                        type: "library.remove",
                        commandId: newCommandId(),
                        entryId: entry.id,
                        revision: entry.revision,
                      })
                    )
                      close();
                  }}
                >
                  {t("library.remove")}
                </button>
                {host.client.librarySkillFiles ? (
                  <button type="button" className="btn ghost" onClick={() => void openManageAllFiles()}>
                    <Icon name="folder" cls="xs" />
                    <span>{t("library.skill.files")}</span>
                  </button>
                ) : null}
                {host.client.libraryPackageExport ? (
                  <button type="button" className="btn ghost" onClick={() => void exportPkg()}>
                    <Icon name="download" cls="xs" />
                    <span>{t("library.skill.exportPkg")}</span>
                  </button>
                ) : null}
              </>
            ) : null}
            <span className="sp" />
            <button
              type="button"
              className="btn"
              onClick={() => {
                if (!dismiss()) close();
              }}
            >
              {t("common.cancel")}
            </button>
          </>
        )}
        <button type="submit" className="btn primary" disabled={mutation.locked}>
          {t("common.save")}
        </button>
      </div>
    </form>
  );
}

type BuiltinCategory = "all" | "core" | "orch" | "knowledge" | "creative";

function builtinSkillCategory(skill: SkillPackage): Exclude<BuiltinCategory, "all"> {
  const domain: string = skill.domain ?? "";
  if (skill.name === "ramulus-history") return "knowledge";
  if (
    domain === "orchestration" ||
    domain === "worktree" ||
    skill.name === "ramulus-orchestration" ||
    skill.name === "ramulus-worktree"
  ) {
    return "orch";
  }
  if (
    domain === "spec" ||
    domain === "plans" ||
    domain === "companion" ||
    skill.name === "ramulus-spec" ||
    skill.name === "ramulus-plans" ||
    skill.name.startsWith("ramulus-companion")
  ) {
    return "knowledge";
  }
  if (
    domain === "genui" ||
    domain === "computer" ||
    skill.name === "ramulus-genui" ||
    skill.name === "ramulus-computer"
  ) {
    return "creative";
  }
  return "core";
}

export function useBuiltinSkillSearch(enabled: boolean, search: string) {
  const host = useHostStore();
  const t = useT();
  const list = host.client.listSkills;
  const { data } = useHostResource<SkillPackage[]>(
    host,
    enabled && list ? "library:skills" : null,
    (signal) => (list ? list(signal) : Promise.resolve([])),
    { staleTimeMs: 60_000, tags: ["library:skills"] },
  );
  const builtins = useMemo(() => (data ?? []).filter((s) => s.source === "builtin"), [data]);
  const matches = useMemo(
    () =>
      search
        ? builtins.filter((skill) => {
            const { title, description } = localizeBuiltinSkillMeta(skill, t);
            return [skill.name, title, description, skill.description].some((value) =>
              value?.toLowerCase().includes(search),
            );
          })
        : builtins,
    [builtins, search, t],
  );
  return { builtins, matches, search };
}

export function BuiltinSkillsSection({
  catalog: { builtins, matches, search },
  onOpenNativeSync,
}: {
  catalog: ReturnType<typeof useBuiltinSkillSearch>;
  onOpenNativeSync?: (tab?: "sync" | "conflicts" | "inventory", options?: { includeBuiltins?: boolean }) => void;
}) {
  const t = useT();
  const api = useShell();
  const host = useHostStore();
  const library = useHostTree((s) => s.library);
  const settings = useLibrarySettings();
  const mutation = useLibraryMutation(null);
  const focusSkill = useUi((s) => s.filter["library:focusSkill"]);
  const openBuiltinsFlag = useUi((s) => s.filter["library:openBuiltins"]);
  const [openSkill, setOpenSkill] = useState<string | null>(null);
  const [category, setCategory] = useState<BuiltinCategory>("all");
  const sectionRef = useRef<HTMLElement>(null);

  const listProfilesFn = host.client.listProfiles;
  const profilesRes = useHostResource<ProfilePackage[]>(
    host,
    listProfilesFn ? "library:profiles" : null,
    (signal) => (listProfilesFn ? listProfilesFn(signal) : Promise.resolve([])),
    { staleTimeMs: 60_000, tags: ["library:profiles"], enabled: Boolean(listProfilesFn) },
  );
  const listSuitesFn = host.client.listSuites;
  const suitesRes = useHostResource<SuitePackage[]>(
    host,
    listSuitesFn ? "library:suites" : null,
    (signal) => (listSuitesFn ? listSuitesFn(signal) : Promise.resolve([])),
    { staleTimeMs: 60_000, tags: ["library:suites"], enabled: Boolean(listSuitesFn) },
  );

  const companionSkillSet = useMemo(() => new Set<string>(COMPANION_ROLE_SKILL_SLUGS), []);
  const generalBuiltinNames = useMemo(
    () => builtins.filter((s) => !companionSkillSet.has(s.name)).map((s) => s.name),
    [builtins, companionSkillSet],
  );
  const builtinPolicy = useMemo(() => normalizeBuiltinSkillsPolicy(settings.builtinSkills), [settings.builtinSkills]);
  const enabledGeneralCount = useMemo(
    () => countEnabledBuiltinSkills(generalBuiltinNames, builtinPolicy),
    [generalBuiltinNames, builtinPolicy],
  );
  const masterOn = enabledGeneralCount > 0;

  const skillUsages = useMemo(() => {
    const map = new Map<string, { profiles: string[]; suites: string[] }>();
    const ensure = (skillName: string) => {
      let entry = map.get(skillName);
      if (!entry) {
        entry = { profiles: [], suites: [] };
        map.set(skillName, entry);
      }
      return entry;
    };
    const addProfile = (skillName: string, profileName: string) => {
      const entry = ensure(skillName);
      if (!entry.profiles.includes(profileName)) entry.profiles.push(profileName);
    };
    const addSuite = (skillName: string, suiteName: string) => {
      const entry = ensure(skillName);
      if (!entry.suites.includes(suiteName)) entry.suites.push(suiteName);
    };

    for (const prof of profilesRes.data ?? []) {
      for (const s of prof.bundledSkills) addProfile(s.name, prof.name);
      for (const s of prof.optionalLibrarySkills) addProfile(s, prof.name);
    }
    for (const suite of suitesRes.data ?? []) {
      for (const s of suite.sharedSkills) addSuite(s.name, suite.name);
      for (const sp of suite.profiles) {
        for (const s of sp.bundledSkills) addSuite(s.name, suite.name);
        for (const s of sp.optionalLibrarySkills) addSuite(s, suite.name);
      }
    }
    for (const e of library) {
      if (e.resource.kind === "profile") {
        for (const s of e.resource.bundledSkills ?? []) addProfile(s.name, e.resource.name);
        for (const s of e.resource.optionalLibrarySkills ?? []) addProfile(s, e.resource.name);
      } else if (e.resource.kind === "suite") {
        for (const s of e.resource.sharedSkills ?? []) addSuite(s.name, e.resource.name);
        for (const sp of e.resource.profiles) {
          for (const s of sp.bundledSkills ?? []) addSuite(s.name, e.resource.name);
          for (const s of sp.optionalLibrarySkills ?? []) addSuite(s, e.resource.name);
        }
      }
    }
    return map;
  }, [library, profilesRes.data, suitesRes.data]);

  const [sectionOpen, setSectionOpen] = useState<boolean>();
  const [searchOpen, setSearchOpen] = useState(true);
  useEffect(() => {
    if (search) setSearchOpen(true);
  }, [search]);

  useEffect(() => {
    if (!openBuiltinsFlag || !builtins.length) return;
    setSectionOpen(true);
    sectionRef.current?.scrollIntoView({ block: "start" });
    api.ui.getState().set((s) => {
      const nextFilter = { ...s.filter };
      delete nextFilter["library:openBuiltins"];
      return { filter: nextFilter };
    });
  }, [api.ui, builtins.length, openBuiltinsFlag]);

  useEffect(() => {
    if (!focusSkill || !builtins.length) return;
    const match = builtins.find((s) => s.name === focusSkill);
    if (!match) return;
    setSectionOpen(true);
    setCategory("all");
    setOpenSkill(match.name);
    api.ui.getState().set((s) => {
      const nextFilter = { ...s.filter };
      delete nextFilter["library:focusSkill"];
      return { filter: nextFilter };
    });
  }, [api.ui, builtins, focusSkill]);

  const categoryCounts = useMemo(() => {
    const counts: Record<BuiltinCategory, number> = {
      all: matches.length,
      core: 0,
      orch: 0,
      knowledge: 0,
      creative: 0,
    };
    for (const s of matches) counts[builtinSkillCategory(s)]++;
    return counts;
  }, [matches]);

  const visible = search || category === "all" ? matches : matches.filter((s) => builtinSkillCategory(s) === category);
  const management = useDeviceAccess();
  if (!matches.length) return null;

  const syncedExternally = Boolean(settings.nativeSync.enabled && settings.nativeSync.includeBuiltinSkills);

  const copyText = (text: string, toastKey: "library.builtin.copiedMd" | "library.builtin.copiedCli") => {
    void copyClientText(text, api.platform).then((ok) => {
      if (ok) api.overlays.toast(t(toastKey), { kind: "ok" });
    });
  };

  const canEditDefaults = !management.remote || management.trust?.domains.includes("defaults");
  const updateBuiltinPolicy = async (nextPolicy: ReturnType<typeof normalizeBuiltinSkillsPolicy>) => {
    if (management.remote) {
      if (canEditDefaults)
        openManagement(api, { task: { kind: "defaults", expected: builtinPolicy, value: nextPolicy } });
      return;
    }
    const ok = await mutation.perform({
      type: "library.settings.update",
      commandId: newCommandId(),
      settings: { ...settings, builtinSkills: nextPolicy },
    });
    if (!ok) {
      api.overlays.toast(t("host.operation.failed"), { kind: "err" });
    }
  };

  return (
    <section ref={sectionRef} className="lib-builtin-section">
      <Disclosure
        variant="section"
        className="lib-builtin-disclosure"
        open={
          search
            ? searchOpen
            : (sectionOpen ?? (management.remote && !library.some((e) => e.resource.kind === "skill")))
        }
        onToggle={search ? setSearchOpen : setSectionOpen}
        summary={
          <span className="lib-builtin-summary">
            <span>{t("library.builtinSkills")}</span>
            <span className={`orch-pill num${!masterOn ? " is-warn" : " is-muted"}`}>
              {search
                ? matches.length
                : masterOn
                  ? t("library.builtin.enabledCount", {
                      enabled: enabledGeneralCount,
                      total: generalBuiltinNames.length,
                    })
                  : t("library.builtin.allOffTag")}
            </span>
            {syncedExternally ? <span className="orch-pill is-run">{t("library.builtin.syncOnTag")}</span> : null}
          </span>
        }
      >
        {!search ? (
          <div className="lib-builtin-toolbar">
            <div className="lib-builtin-cats" role="tablist" aria-label={t("library.builtinSkills")}>
              {(["all", "core", "orch", "knowledge", "creative"] as const).map((cat) => {
                if (cat !== "all" && categoryCounts[cat] === 0) return null;
                const active = category === cat;
                return (
                  <button
                    key={cat}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    className={`lib-mini-pill${active ? " is-on" : ""}`}
                    onClick={() => setCategory(cat)}
                  >
                    <span>{t(`library.builtin.cat.${cat}`)}</span>
                    <span className="num"> ({categoryCounts[cat]})</span>
                  </button>
                );
              })}
            </div>
            <div className="lib-builtin-toolbar-acts">
              <label className="lib-builtin-master">
                <span>{t("library.builtin.masterToggle")}</span>
                <button
                  type="button"
                  role="switch"
                  aria-checked={masterOn}
                  aria-label={t("draft.builtins.masterAria")}
                  className="switch"
                  disabled={mutation.locked || !canEditDefaults}
                  onClick={() => void updateBuiltinPolicy(toggleAllBuiltinSkillsInPolicy(!masterOn))}
                />
              </label>
              {management.remote ? (
                !canEditDefaults ? (
                  <span className="dim">{t(mutation.canWrite ? "management.readonly" : "management.viewOnly")}</span>
                ) : null
              ) : onOpenNativeSync ? (
                <button
                  type="button"
                  className="btn xs ghost"
                  onClick={() => onOpenNativeSync("sync", { includeBuiltins: true })}
                >
                  <Icon name="sliders" cls="xs" />
                  <span>{t("library.builtin.syncCta")}</span>
                </button>
              ) : null}
            </div>
          </div>
        ) : null}

        <ul className="library-rows lib-builtin-rows">
          {visible.map((skill) => {
            const expanded = openSkill === skill.name;
            const refKeys = Object.keys(skill.references ?? {});
            const cliCmd = `ramulus skills get ${skill.name}`;
            const usages = skillUsages.get(skill.name) ?? { profiles: [], suites: [] };
            const hasBundleUsages = usages.profiles.length > 0 || usages.suites.length > 0;
            const isCompanionRole = companionSkillSet.has(skill.name);
            const isEnabled = isCompanionRole || isBuiltinSkillEnabled(skill.name, builtinPolicy);
            const loc = localizeBuiltinSkillMeta(skill, t);
            const showFriendlyTitle = loc.title !== skill.name;
            return (
              <li
                key={skill.name}
                className={`lib-expandable-item${!isEnabled ? " is-builtin-off" : ""}`}
                data-builtin-skill={skill.name}
              >
                <div className="lib-expandable-row">
                  <button
                    type="button"
                    className="library-entry"
                    aria-expanded={expanded}
                    onClick={() => setOpenSkill(expanded ? null : skill.name)}
                  >
                    <LibraryItemIcon
                      kind="skill"
                      name={skill.name}
                      description={skill.description}
                      domain={skill.domain}
                      emoji={extractSkillEmoji(skill.entryMarkdown)}
                      size={34}
                    />
                    <span className="library-entry-copy">
                      <strong>
                        {showFriendlyTitle ? <span>{loc.title}</span> : null}
                        <span className={`mono${showFriendlyTitle ? " lib-builtin-slug" : ""}`}>{skill.name}</span>
                        {refKeys.length > 0 ? (
                          <span className="orch-pill is-muted lib-inline-pill num">
                            {t("library.builtin.refsCount", { count: refKeys.length })}
                          </span>
                        ) : null}
                      </strong>
                      <small>{loc.description || skill.description}</small>
                    </span>
                  </button>
                  <div className="lib-row-actions">
                    <button
                      type="button"
                      className="ibtn sm"
                      title={t("library.builtin.copyMd")}
                      aria-label={t("library.builtin.copyMd")}
                      onClick={() => copyText(skill.entryMarkdown, "library.builtin.copiedMd")}
                    >
                      <Icon name="copy" cls="xs" />
                    </button>
                    {!isCompanionRole ? (
                      <button
                        type="button"
                        role="switch"
                        aria-checked={isEnabled}
                        aria-label={showFriendlyTitle ? `${loc.title} (${skill.name})` : skill.name}
                        className="switch"
                        disabled={mutation.locked || !canEditDefaults}
                        data-builtin-lib-toggle={skill.name}
                        onClick={() =>
                          void updateBuiltinPolicy(
                            toggleBuiltinSkillInPolicy(builtinPolicy, skill.name, !isEnabled, generalBuiltinNames),
                          )
                        }
                      />
                    ) : null}
                  </div>
                </div>
                {expanded ? (
                  <div className="lib-detail-drawer">
                    {hasBundleUsages ? (
                      <div className="lib-xref-row">
                        {usages.profiles.map((pn) => (
                          <button
                            key={`p:${pn}`}
                            type="button"
                            className="orch-chip is-btn mono"
                            onClick={() =>
                              api.ui.getState().set((s) => ({
                                filter: { ...s.filter, "library:sec": "profiles", "library:focusProfile": pn },
                              }))
                            }
                          >
                            <Icon name="agent" cls="xs" />
                            <span>{pn}</span>
                          </button>
                        ))}
                        {usages.suites.map((sn) => (
                          <button
                            key={`s:${sn}`}
                            type="button"
                            className="orch-chip is-btn is-lib mono"
                            onClick={() =>
                              api.ui.getState().set((s) => ({
                                filter: {
                                  ...s.filter,
                                  "library:sec": "suites",
                                  "library:focusSuite": sn,
                                },
                              }))
                            }
                          >
                            <Icon name="suites" cls="xs" />
                            <span>{sn}</span>
                          </button>
                        ))}
                      </div>
                    ) : null}
                    <div className="lib-builtin-cli-strip">
                      <span className="dim">{t("library.builtin.cliCommandLabel")}</span>
                      <code className="mono">{cliCmd}</code>
                      <button
                        type="button"
                        className="btn xs"
                        onClick={() => copyText(cliCmd, "library.builtin.copiedCli")}
                      >
                        <Icon name="copy" cls="xs" />
                        <span>{t("common.copy")}</span>
                      </button>
                    </div>
                    <SkillMarkdownDocument text={skill.entryMarkdown} className="lib-builtin-md" />
                    {refKeys.length > 0 ? (
                      <div className="lib-ref-list">
                        <span className="dim">{t("library.references")}</span>
                        {refKeys.map((rk) => (
                          <Disclosure key={rk} className="lib-ref-item" mono summary={`references/${rk}`}>
                            {rk.toLowerCase().endsWith(".md") ? (
                              <SkillMarkdownDocument text={skill.references[rk] ?? ""} />
                            ) : (
                              <pre className="lib-code-preview">{skill.references[rk]}</pre>
                            )}
                          </Disclosure>
                        ))}
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      </Disclosure>
    </section>
  );
}
