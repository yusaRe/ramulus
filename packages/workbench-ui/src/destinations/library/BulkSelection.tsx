import { useDeviceAccess } from "../../device-management/access.ts";
import { openManagement } from "../../device-management/DevicePanel.tsx";
import { rawLibraryId } from "./target-catalog.ts";
import "./bulk.css";
import { newCommandId } from "@ramulus/client";
import type { CommandOf, LibraryEntry, NativeSyncStatus } from "@ramulus/core";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { useT } from "../../i18n.tsx";
import { Icon } from "../../icons.tsx";
import { useShell } from "../../shell/context.ts";
import { type MenuItem, useDialogDismiss } from "../../ui/overlays.tsx";
import { WizardToggleList, WizardToggleRow } from "../../ui/Wizard.tsx";
import {
  type AssignmentAction,
  assignmentPlan,
  type BulkAction,
  batchCounts,
  bulkCandidates,
  changeSelection,
  countReceipt,
  describeCounts,
  entryChunks,
} from "./bulk.ts";
import { LibraryItemIcon, libraryEntryIconProps } from "./LibraryItemIcon.tsx";
import { LibraryError, useLibraryMutation, useLibrarySettings } from "./shared.tsx";
import { useLibraryEntries } from "./TargetSelection.tsx";
import type { LibraryAgent } from "./target-catalog.ts";

const labels = {
  pause: "library.bulk.pause",
  resume: "library.bulk.resume",
  offHere: "library.wysiwyg.offHere",
  onHere: "library.bulk.onHere",
  group: "library.bulk.group",
  ungroup: "library.bulk.ungroup",
  delete: "library.remove",
} as const;
type Props = {
  selected: LibraryEntry[];
  matches: LibraryEntry[];
  only: boolean;
  setOnly: (v: boolean) => void;
  setIds: (ids: Set<string>) => void;
  workspaceId: string | null;
  batchEdit: boolean;
  locked: boolean;
  showBatch: (entries: LibraryEntry[], intent?: { targets: string[]; action: AssignmentAction }) => void;
  focused?: LibraryAgent | undefined;
  status?: NativeSyncStatus | null | undefined;
  hostName?: string | null | undefined;
  collapsedCount: number;
  filterIds: Set<string>;
  onCopyMcp?: ((entries: LibraryEntry[]) => void) | undefined;
  onCheck?: ((ids: string[]) => void) | undefined;
  onExport: (entries: LibraryEntry[]) => void;
  impact: (entries: LibraryEntry[]) => ReactNode;
  onComplete: (pending: Set<string>) => void;
};

export function SelectGroup({
  rows,
  selected,
  setIds,
  name,
}: {
  rows: LibraryEntry[];
  selected: ReadonlySet<string>;
  setIds: (ids: Set<string>) => void;
  name: string;
}) {
  const t = useT();
  const ids = rows.map((e) => e.id);
  const count = ids.filter((id) => selected.has(id)).length;
  const full = count === ids.length;
  return (
    <input
      type="checkbox"
      className="lib-select-cb"
      aria-label={[
        name,
        t("library.scope.selectGroup", { count: rows.length }),
        t("library.wysiwyg.selectedCount", { count }),
      ].join(" · ")}
      checked={full}
      ref={(el) => {
        if (el) el.indeterminate = !!count && !full;
      }}
      onChange={() => setIds(changeSelection(selected, ids, full ? "remove" : "add"))}
    />
  );
}

export function BulkSelection(props: Props) {
  const { selected, matches, only, setOnly, setIds, locked, showBatch, onCheck, onExport } = props;
  const t = useT();
  const { overlays } = useShell();
  const ids = new Set(selected.map((e) => e.id));
  const visible = matches.map((e) => e.id);
  const inFilter = visible.filter((id) => ids.has(id)).length;
  const hidden = selected.filter((e) => !props.filterIds.has(e.id)).length;
  const management = useDeviceAccess();
  const sharedDir = useLibrarySettings().nativeSync.sharedAgentsSkillsDir;
  const focused = props.focused;
  const quick = focused ? assignmentPlan(selected, focused, props.workspaceId, props.status, sharedDir) : null;
  const direct = (action: AssignmentAction) => {
    if (focused) showBatch(selected, { targets: [focused.id], action });
  };
  const full = visible.length > 0 && inFilter === visible.length;
  const assignable = selected.some((e) => !e.disabled && !e.offHere && e.resource.kind !== "suite");
  const mcps = selected.some((e) => e.resource.kind === "mcp" && !e.disabled && !e.offHere)
    ? selected.map((e) => e.id)
    : [];
  const openAction = (action: BulkAction) => {
    overlays.dialog((close) => <BulkReview {...props} action={action} close={close} />, {
      title: t(labels[action]),
      sub: [
        props.hostName,
        t("library.wysiwyg.selectedCount", { count: ids.size }),
        hidden ? t("library.bulk.hidden", { count: hidden }) : "",
      ]
        .filter(Boolean)
        .join(" · "),
      cls: "lib-bulk-dialog",
    });
  };
  const options = (anchor: HTMLElement) => {
    const commands: MenuItem[] = [];
    const action = (kind: BulkAction) => {
      const count = bulkCandidates(selected, kind).length;
      if (!count) return;
      commands.push({
        label: t(labels[kind]),
        disabled: locked,
        run: () => openAction(kind),
        ...(kind === "delete" ? { icon: "trash" as const, danger: true } : {}),
      });
    };
    if (!management.remote) {
      action("pause");
      action("resume");
      action("offHere");
      action("onHere");
    }
    if (props.batchEdit && selected.every((e) => e.resource.kind === "skill")) {
      commands.push({ sep: true });
      action("group");
      action("ungroup");
    }
    commands.push({ sep: true });
    if (props.onCopyMcp && selected.some((e) => e.resource.kind === "mcp"))
      commands.push({
        label: t("library.scope.copyMcp"),
        disabled: locked,
        run: () => props.onCopyMcp?.(selected.filter((e) => e.resource.kind === "mcp")),
      });
    commands.push({ label: t("library.bulk.export"), icon: "download", run: () => onExport(selected) }, { sep: true });
    action("delete");
    overlays.menu(anchor, commands, { align: "end" });
  };
  return (
    <section className="lib-bulk-bar" aria-label={t("library.wysiwyg.select")}>
      <div className="lib-bulk-set">
        <button
          type="button"
          className="btn sm"
          disabled={!visible.length || only}
          title={t(full ? "library.bulk.clearMatches" : "library.bulk.selectMatches")}
          onClick={() => setIds(changeSelection(ids, visible, full ? "remove" : "add"))}
        >
          {t(full ? "library.noneAgents" : "library.allAgents")}
        </button>
        <button
          type="button"
          className="btn sm ghost"
          disabled={only || !visible.length}
          onClick={() => setIds(changeSelection(ids, visible, "invert"))}
        >
          {t("library.bulk.invert")}
        </button>
        <button
          type="button"
          className="lib-bulk-count"
          aria-pressed={only}
          disabled={!ids.size}
          title={t("library.bulk.selectedOnly")}
          onClick={() => setOnly(!only)}
        >
          <span>{t("library.wysiwyg.selectedCount", { count: ids.size })}</span>
          {only ? <span>{t("library.bulk.selectedOnly")}</span> : null}
          {props.collapsedCount && !only ? (
            <small>{t("library.scope.collapsed", { count: props.collapsedCount })}</small>
          ) : null}
          {hidden > 0 && !only ? <small>{t("library.bulk.hidden", { count: hidden })}</small> : null}
          <Icon name={only ? "check" : "read"} cls="xs" />
        </button>
        {ids.size ? (
          <button
            type="button"
            className="ibtn sm"
            aria-label={t("library.bulk.clear")}
            title={t("library.bulk.clear")}
            onClick={() => setIds(new Set())}
          >
            <Icon name="x" cls="xs" />
          </button>
        ) : null}
      </div>
      <div className="lib-bulk-set">
        {quick && focused && assignable ? (
          <div className="lib-focused-actions">
            {quick.enable.length ? (
              <button type="button" className="btn sm primary" disabled={locked} onClick={() => direct("enable")}>
                {t("library.scope.enableFor", { agent: focused.name, count: quick.enable.length })}
              </button>
            ) : null}
            {quick.disable.length ? (
              <button type="button" className="btn sm" disabled={locked} onClick={() => direct("disable")}>
                {t("library.scope.disableFor", { agent: focused.name, count: quick.disable.length })}
              </button>
            ) : null}
            {quick.inherit.length ? (
              <button type="button" className="btn sm" disabled={locked} onClick={() => direct("inherit")}>
                {t("library.bulk.inherit")}
              </button>
            ) : null}
          </div>
        ) : null}
        {props.batchEdit && selected.length > 0 && selected.every((e) => e.resource.kind === "skill") ? (
          <button type="button" className="btn sm" disabled={locked} onClick={() => openAction("group")}>
            {t("library.bulk.group")}
          </button>
        ) : null}
        {mcps.length && onCheck ? (
          <button type="button" className="btn sm" disabled={locked} onClick={() => onCheck(mcps)}>
            {t("library.mcp.check")}
          </button>
        ) : null}
        {assignable ? (
          <button type="button" className="btn sm primary" disabled={locked} onClick={() => showBatch(selected)}>
            {t(focused ? "library.scope.other" : "library.agents.batch")}
          </button>
        ) : null}
        <button
          type="button"
          className="btn sm"
          aria-haspopup="menu"
          disabled={!ids.size}
          onClick={(e) => options(e.currentTarget)}
        >
          <Icon name="more" cls="xs" />
          {t("common.more")}
        </button>
      </div>
    </section>
  );
}

export function BulkReview({
  wholeGroup,
  action,
  close,
  selected,
  impact,
  workspaceId,
  batchEdit,
  onComplete,
}: Pick<Props, "selected" | "workspaceId" | "impact" | "batchEdit" | "onComplete"> & {
  wholeGroup?: string;
  action: BulkAction;
  close: () => void;
}) {
  const t = useT();
  const api = useShell();
  const mutation = useLibraryMutation(workspaceId);
  const latest = useLibraryEntries(workspaceId);
  const [reviewed, setReviewed] = useState(selected);
  const [group, setGroup] = useState(wholeGroup ?? "");
  const [mergeApproved, setMergeApproved] = useState("");
  const [excluded, setExcluded] = useState(new Set<string>());
  const [putBack, setPutBack] = useState(true);
  const [busy, setBusy] = useState(false);
  const receipts = useRef(batchCounts());
  const [done, setDone] = useState(new Set<string>());
  const [started, setStarted] = useState(false);
  const live = useRef(false);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  const groupName = group.trim();
  const groups = [...new Set(latest.flatMap((e) => (e.resource.kind === "skill" && e.group ? [e.group] : [])))].sort();
  const merge = !!wholeGroup && groupName !== wholeGroup && groups.includes(groupName);
  const eligible = bulkCandidates(reviewed, action, groupName);
  const displayMembers = wholeGroup ? reviewed : eligible;
  const candidates = eligible.filter((e) => !excluded.has(e.id));
  const remaining = candidates.filter((e) => !done.has(e.id));
  const now = new Map(latest.map((e) => [e.id, e.revision]));
  const currentMembers = wholeGroup ? latest.filter((e) => e.resource.kind === "skill" && e.group === wholeGroup) : [];
  const stale =
    remaining.some((e) => now.get(e.id) !== e.revision) ||
    (!!wholeGroup && currentMembers.some((e) => !reviewed.some((r) => r.id === e.id)));
  const origins = remaining.filter((e) => e.resource.kind === "skill" && e.homeOrigin);
  const skipped = eligible.length - candidates.length;
  const unchanged = reviewed.length - eligible.length;
  const uncertain = mutation.problem?.unresolved;
  const stop = useRef(false);
  const [stopping, setStopping] = useState(false);
  const blocked = busy || mutation.busy || !!uncertain;
  useDialogDismiss(() => blocked);
  const dangerous = action === "delete";
  const local = action === "offHere" || action === "onHere";
  const management = useDeviceAccess();
  const grouping = action === "group" || action === "ungroup";
  const unsupported =
    management.remote &&
    (local ||
      (!dangerous && !grouping) ||
      (grouping &&
        (!management.trust?.domains.includes("defaults") ||
          remaining.length > 128 ||
          remaining.some((e) => e.id.includes("~") && !e.id.startsWith(`${management.source?.reference}~`)))));
  const canApply =
    !unsupported &&
    !busy &&
    !mutation.locked &&
    !stale &&
    (!merge || mergeApproved === groupName) &&
    !!remaining.length &&
    (action !== "group" || !!groupName);
  const finish = (handled: Set<string>) => {
    const left = new Set(candidates.filter((e) => !handled.has(e.id)).map((e) => e.id));
    onComplete(left);
    if (!left.size) {
      const counts = receipts.current;
      api.overlays.toast(describeCounts(t, { ...counts, skipped, unchanged: counts.unchanged + unchanged }), {
        kind: counts.unknown ? "info" : "ok",
      });
      close();
    }
  };
  const accepted = (ids: string[], result: Record<string, string> | null) => {
    countReceipt(receipts.current, ids.length, dangerous ? result?.removedCount : result?.updatedCount);
    const next = new Set(done);
    for (const id of ids) next.add(id);
    setDone(next);
    finish(next);
  };
  const apply = async () => {
    if (!canApply) return;
    if (management.remote && grouping) {
      openManagement(api, {
        task: {
          kind: "group",
          entries: remaining.map((e) => ({ entryId: rawLibraryId(e.id), revision: e.revision })),
          value: action === "group" ? groupName : null,
        },
        saved: () => {
          onComplete(new Set());
          close();
        },
      });
      return;
    }
    stop.current = false;
    setStopping(false);
    setBusy(true);
    setStarted(true);
    const handled = new Set(done);
    try {
      for (const rows of entryChunks(remaining, batchEdit || dangerous ? 200 : 1)) {
        if (!live.current || stop.current) break;
        const entries = rows.map((e) => ({ entryId: e.id, revision: e.revision }));
        const first = rows[0];
        if (!first) continue;
        let ok: boolean;
        if (dangerous) {
          ok = await mutation.perform(
            {
              type: "library.removeBatch",
              commandId: newCommandId(),
              entries,
              putBack: !!origins.length && putBack,
            },
            (result) => countReceipt(receipts.current, rows.length, result?.removedCount),
          );
        } else if (batchEdit) {
          const change: CommandOf<"library.editBatch">["change"] = local
            ? { kind: "offHere", value: action === "offHere" }
            : action === "group" || action === "ungroup"
              ? { kind: "group", value: action === "group" ? groupName : null }
              : { kind: "disabled", value: action === "pause" };
          ok = await mutation.perform(
            { type: "library.editBatch", commandId: newCommandId(), entries, change },
            (result) => countReceipt(receipts.current, rows.length, result?.updatedCount),
          );
        } else if (local)
          ok = await mutation.perform({
            type: "library.setOffHere",
            entryId: first.id,
            commandId: newCommandId(),
            offHere: action === "offHere",
          });
        else
          ok = await mutation.perform({
            type: "library.setDisabled",
            entryId: first.id,
            commandId: newCommandId(),
            disabled: action === "pause",
          });
        if (!ok) break;
        if (!batchEdit && !dangerous) receipts.current.unknown += rows.length;
        for (const e of rows) handled.add(e.id);
        setDone(new Set(handled));
      }
      if (handled.size > done.size) finish(handled);
    } finally {
      setBusy(false);
    }
  };
  const refreshReview = () => {
    const fresh = new Map(latest.map((e) => [e.id, e]));
    const next = wholeGroup
      ? [...reviewed.filter((e) => done.has(e.id)), ...currentMembers.filter((e) => !done.has(e.id))]
      : reviewed.flatMap((e) => (done.has(e.id) ? [e] : (fresh.get(e.id) ?? [])));
    setReviewed(next);
    mutation.clearRejected();
    setStarted(false);
    if (!bulkCandidates(next, action, groupName).some((e) => !done.has(e.id) && !excluded.has(e.id))) {
      onComplete(new Set());
      close();
    }
  };
  return (
    <>
      <div className="lib-bulk-body">
        {unsupported ? (
          <p>{t(grouping ? "management.single" : "management.local", { host: management.name })}</p>
        ) : null}
        {action === "group" ? (
          <label className="field">
            <span className="lbl">{t("library.bulk.groupName")}</span>
            <input
              className="input"
              value={group}
              disabled={started}
              maxLength={128}
              onChange={(e) => {
                setMergeApproved("");
                setGroup(e.currentTarget.value);
              }}
            />
          </label>
        ) : null}
        {action === "group" && groups.length ? (
          <div className="lib-existing-groups">
            {groups
              .filter((n) => n !== wholeGroup && n.toLocaleLowerCase().includes(groupName.toLocaleLowerCase()))
              .map((n) => (
                <button
                  key={n}
                  className="btn sm"
                  type="button"
                  disabled={started}
                  aria-pressed={n === groupName}
                  onClick={() => {
                    setMergeApproved("");
                    setGroup(n);
                  }}
                >
                  {n}
                </button>
              ))}
          </div>
        ) : null}
        {merge ? (
          <WizardToggleList>
            <WizardToggleRow
              title={t("library.scope.merge", { name: groupName })}
              checked={mergeApproved === groupName}
              disabled={started}
              onChange={(v) => setMergeApproved(v ? groupName : "")}
            />
          </WizardToggleList>
        ) : null}
        <p>
          {wholeGroup
            ? t("library.scope.groupImpact", { name: wholeGroup, count: displayMembers.length - done.size })
            : dangerous
              ? t("library.bulk.deleteConfirm", { count: remaining.length })
              : local
                ? t("library.bulk.hereHint")
                : t("library.preview.scopeAll")}
        </p>
        {!local && action !== "group" && action !== "ungroup" ? impact(remaining) : null}
        <ul className="lib-bulk-checklist" aria-label={t("library.bulk.selection")}>
          {displayMembers
            .filter((e) => !done.has(e.id))
            .map((entry) => (
              <li key={entry.id}>
                <label>
                  <input
                    type="checkbox"
                    className="lib-select-cb"
                    checked={!excluded.has(entry.id)}
                    disabled={started || !!wholeGroup}
                    onChange={() => setExcluded((prev) => changeSelection(prev, [entry.id], "invert"))}
                  />
                  <LibraryItemIcon {...libraryEntryIconProps(entry)} size={28} />
                  <span>{entry.resource.name}</span>
                  {entry.group ? <small>{entry.group}</small> : null}
                </label>
              </li>
            ))}
        </ul>
        {dangerous && origins.length ? (
          <WizardToggleList>
            <WizardToggleRow
              title={t("library.bulk.putBack")}
              description={origins.map((e) => e.homeOrigin?.path).join("\n")}
              checked={putBack}
              disabled={started}
              onChange={setPutBack}
            />
          </WizardToggleList>
        ) : null}
        {stale && !busy && !uncertain ? (
          <div className="notice" role="alert">
            {t("library.bulk.reviewAgain")}
          </div>
        ) : (
          <LibraryError
            mutation={mutation}
            onRecovered={(result) => {
              if (uncertain && "entries" in uncertain)
                accepted(
                  uncertain.entries.map((e) => e.entryId),
                  result,
                );
              else if (uncertain && "entryId" in uncertain) accepted([uncertain.entryId], result);
            }}
          />
        )}
      </div>
      <div className="dlg-f">
        <span className="lib-bulk-feedback" role="status">
          {busy
            ? t("library.bulk.progress", { done: done.size, total: candidates.length })
            : done.size
              ? t("library.bulk.partial", { done: done.size, left: remaining.length })
              : [
                  t("library.bulk.willChange", { count: remaining.length }),
                  unchanged ? t("library.bulk.unchanged", { count: unchanged }) : "",
                  skipped ? t("library.bulk.skip", { count: skipped }) : "",
                ]
                  .filter(Boolean)
                  .join(" · ")}
        </span>
        {busy && remaining.length > (batchEdit || dangerous ? 200 : 1) ? (
          <button
            type="button"
            className="btn sm"
            disabled={stopping}
            onClick={() => {
              stop.current = true;
              setStopping(true);
            }}
          >
            {t("library.scope.stop")}
          </button>
        ) : (
          <button className="btn" type="button" disabled={blocked} onClick={close}>
            {t("common.cancel")}
          </button>
        )}
        {stale && !busy && !uncertain ? (
          <button className="btn primary" type="button" onClick={refreshReview}>
            {t("library.bulk.preview")}
          </button>
        ) : (
          <button
            className={dangerous ? "btn danger solid" : "btn primary"}
            type="button"
            disabled={!canApply}
            onClick={() => void apply()}
          >
            {action === "group" && groupName
              ? groups.includes(groupName) && groupName !== wholeGroup
                ? t("library.scope.join", { name: groupName })
                : t(wholeGroup ? "library.scope.rename" : "library.scope.createGroup")
              : t(wholeGroup ? "library.scope.dissolve" : labels[action])}
          </button>
        )}
      </div>
    </>
  );
}
