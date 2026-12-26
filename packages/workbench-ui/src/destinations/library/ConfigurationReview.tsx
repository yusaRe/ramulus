import { newCommandId } from "@ramulus/client";
import type { InstructionSetPreview, LibraryEntry, NativeSyncStatus, ProjectMcpPreview } from "@ramulus/core";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useHostStore, useHostTree } from "../../host.tsx";
import { useT } from "../../i18n.tsx";
import { ExecLogo, Icon } from "../../icons.tsx";
import { copyClientText } from "../../platform-io.ts";
import { useShell } from "../../shell/context.ts";
import { useDialogDismiss } from "../../ui/overlays.tsx";
import { SurfacePending } from "../../ui/SurfacePending.tsx";
import { entryChunks } from "./bulk.ts";
import { LibraryError, useLibraryMutation, useLibrarySettings } from "./shared.tsx";
import { useLibraryEntries, useTargetCatalog } from "./TargetSelection.tsx";
import "./configuration-review.css";

function useReview<T>(load: (signal: AbortSignal) => Promise<T>, enabled: boolean) {
  const [epoch, setEpoch] = useState(0);
  const request = useMemo(() => ({ load, epoch, enabled }), [load, epoch, enabled]);
  const [response, setResponse] = useState<{ request: typeof request; data?: T; error?: boolean }>();
  useEffect(() => {
    if (!enabled) return;
    const c = new AbortController();
    void load(c.signal).then(
      (data) => {
        if (!c.signal.aborted) setResponse({ request, data });
      },
      () => {
        if (!c.signal.aborted) setResponse({ request, error: true });
      },
    );
    return () => c.abort();
  }, [request, load, enabled]);
  const current = response?.request === request ? response : null;
  return { data: current?.data, error: current?.error, reload: () => setEpoch((v) => v + 1) };
}

function ReviewState({ error, retry }: { error: boolean | undefined; retry: () => void }) {
  const t = useT();
  return error ? (
    <div className="notice err" role="alert">
      {t("library.config.failed")}{" "}
      <button type="button" className="btn sm" onClick={retry}>
        {t("common.retry")}
      </button>
    </div>
  ) : (
    <SurfacePending variant="lines" labelKey="library.loading" />
  );
}

export function ProjectCopy({
  entries,
  status,
  workspaceId,
  close,
}: {
  entries: LibraryEntry[];
  status: NativeSyncStatus | null | undefined;
  workspaceId: string | null;
  close: () => void;
}) {
  const host = useHostStore(),
    t = useT(),
    api = useShell();
  const catalog = useTargetCatalog(status, workspaceId);
  const identity = useHostTree((s) => JSON.stringify([s.host?.id, s.host?.dataEpoch]));
  const [origin] = useState(identity);
  const live = useHostTree(
    (s) => (workspaceId ? (host.connectionForWorkspace?.(workspaceId) ?? s.connection) : s.connection) === "live",
  );
  const all = useLibraryEntries(workspaceId);
  const options = [...catalog.values()].filter(
    (a) => a.installed && !a.profile && !a.native?.gone && a.native?.projectMcpFile,
  );
  const [selected, setSelected] = useState("");
  const agent = options.find((a) => a.id === selected) ?? (!selected ? options[0] : undefined);
  const [batch, setBatch] = useState(0);
  const [failed, setFailed] = useState<ProjectMcpPreview>();
  const pages = useMemo(() => entryChunks(entries.filter((e) => e.resource.kind === "mcp")), [entries]);
  const page = pages[batch] ?? [];
  const revisions = new Map(all.map((e) => [e.id, e.revision]));
  const stale = identity !== origin || page.some((e) => revisions.get(e.id) !== e.revision);
  const executor = agent?.id;
  const supported = !!host.client.libraryProjectMcpPreview && !!status?.supportsProjectMcpCopy;
  const load = useCallback(
    (signal: AbortSignal) => {
      if (!host.client.libraryProjectMcpPreview || !executor) throw Error("No preview");
      return host.client.libraryProjectMcpPreview(
        { executor, entries: page.map((e) => ({ entryId: e.id, revision: e.revision })) },
        signal,
      );
    },
    [host.client, executor, page],
  );
  const { data, error, reload } = useReview(load, supported && live && !stale && !!executor && !!page.length);
  const preview = data?.executor === executor && data?.file === agent?.native?.projectMcpFile ? data : null;
  const copy = async () => {
    if (!preview?.text || !preview.included.length) return;
    const ok = await copyClientText(preview.text, api.platform).catch(() => false);
    if (ok) api.overlays.toast(t("set.copied"), { kind: "ok" });
    else setFailed(preview);
  };
  return (
    <div className="lib-config">
      <div className="lib-config-body">
        {supported ? (
          <fieldset className="lib-config-targets" aria-label={t("library.effective.agentLabel")}>
            {options.map((a) => (
              <button
                key={a.id}
                type="button"
                className="btn sm"
                aria-pressed={a.id === executor}
                onClick={() => setSelected(a.id)}
              >
                <ExecLogo executor={a.logo} />
                {a.name}
              </button>
            ))}
          </fieldset>
        ) : null}
        {pages.length > 1 ? (
          <div className="lib-config-pages">
            <button
              type="button"
              className="ibtn"
              aria-label={t("history.quick.previousPage")}
              disabled={!batch}
              onClick={() => setBatch(batch - 1)}
            >
              <Icon name="back" cls="sm" />
            </button>
            <span>{t("library.config.page", { page: batch + 1, total: pages.length })}</span>
            <button
              type="button"
              className="ibtn"
              aria-label={t("history.quick.nextPage")}
              disabled={batch === pages.length - 1}
              onClick={() => setBatch(batch + 1)}
            >
              <Icon name="arrowR" cls="sm" />
            </button>
          </div>
        ) : null}
        {!supported ? (
          <p>{t("library.config.upgrade")}</p>
        ) : !live ? (
          <p>{t("library.offline")}</p>
        ) : stale ? (
          <p role="alert">{t("library.bulk.reviewAgain")}</p>
        ) : !agent ? (
          <p>{t("library.delivery.unsupported")}</p>
        ) : !preview ? (
          <ReviewState error={error || !!data} retry={reload} />
        ) : (
          <>
            <div className="lib-config-file">
              <strong>{preview.file}</strong>
              <span>{preview.format.toUpperCase()}</span>
            </div>
            {preview.included.length ? <p>{preview.included.join(" · ")}</p> : null}
            {preview.variables.length ? (
              <p className="notice">
                {t("library.config.variables")} <code>{preview.variables.join(", ")}</code>
              </p>
            ) : null}
            {preview.skipped.length ? (
              <section className="lib-config-skips">
                <strong>{t("library.bulk.skip", { count: preview.skipped.length })}</strong>
                {preview.skipped.map((s) => (
                  <p key={s.name}>
                    {s.name} ·{" "}
                    {t(
                      s.reason === "sensitive"
                        ? "library.config.unsafe"
                        : s.reason === "changed"
                          ? "library.bulk.reviewAgain"
                          : s.reason === "unavailable"
                            ? "library.bulk.offScope"
                            : "library.delivery.unsupported",
                    )}
                  </p>
                ))}
              </section>
            ) : null}
            {preview.text ? (
              <pre className="lp-code lp-raw" dir="ltr">
                {preview.text}
              </pre>
            ) : null}
            {failed === preview ? (
              <p className="notice err" role="alert">
                {t("library.config.manual")}
              </p>
            ) : null}
          </>
        )}
      </div>
      <div className="dlg-f">
        <span className="lib-config-note">{t("library.config.savedOnly")}</span>
        <button type="button" className="btn" onClick={close}>
          {t("common.close")}
        </button>
        <button
          type="button"
          className="btn primary"
          disabled={!preview?.text || !preview.included.length || stale || !live}
          onClick={() => void copy()}
        >
          <Icon name="copy" cls="sm" />
          {t("common.copy")}
        </button>
      </div>
    </div>
  );
}

type Impact = InstructionSetPreview["changes"][number];
export function switchOutcome(row: Impact, setId: string, status?: NativeSyncStatus) {
  if (row.state === "local" || row.state === "session") return row.state;
  if (!status || !row.file) return "unverified";
  if (status.problems.some((p) => p.path === row.file && p.kind === "instruction")) return "conflict";
  const match = status.instructionFiles?.find(
    (item) => item.path === row.file && item.executor === row.executor && item.workspaceId === row.workspaceId,
  );
  if (match?.setId === setId) return "written";
  if (row.state === "withdraw" && status.withdrawnInstructionFiles?.includes(row.file)) return "withdrawn";
  return "unverified";
}
const effectLabels = {
  local: "library.protect.local",
  session: "library.delivery.session",
  unverified: "library.delivery.pending",
  conflict: "library.delivery.reviewIssues",
  write: "library.config.write",
  withdraw: "library.config.withdraw",
  written: "library.assets.written",
  withdrawn: "library.config.withdrawn",
} as const;

export function SetReview({ setId, close }: { setId: string; close: () => void }) {
  const host = useHostStore(),
    t = useT();
  const settings = useLibrarySettings();
  const mutation = useLibraryMutation(null);
  const targets = useTargetCatalog();
  const [applied, setApplied] = useState<InstructionSetPreview>();
  const [status, setStatus] = useState<NativeSyncStatus>();
  const [invalid, setInvalid] = useState(false);
  const current = useHostTree((s) => JSON.stringify([s.host?.id, s.host?.dataEpoch]));
  const [origin] = useState(current);
  const same = origin === current;
  const [refresh, setRefresh] = useState(0);
  const unresolved = !!mutation.problem?.unresolved;
  useDialogDismiss(() => mutation.busy || unresolved);
  const load = useCallback(
    (signal: AbortSignal) => {
      if (!host.client.libraryInstructionSetPreview) throw Error("No preview");
      return host.client.libraryInstructionSetPreview(setId, signal);
    },
    [host.client, setId],
  );
  const { data, error, reload } = useReview(
    load,
    same && mutation.live && !applied && !!host.client.libraryInstructionSetPreview,
  );
  const preview = applied ?? data;
  const stale =
    invalid ||
    !same ||
    (!applied && preview && (preview.from !== settings.activeInstructionSetId || preview.to !== setId));
  const name = (id: string) => settings.instructionSets.find((s) => s.id === id)?.name ?? id;
  const finish = (review: InstructionSetPreview) => {
    setApplied(review);
    setInvalid(false);
    host.resources?.invalidate("library:native");
  };
  const apply = async () => {
    if (!preview || stale || mutation.locked || applied) return;
    const ok = await mutation.perform({
      type: "library.switchInstructionSet",
      commandId: newCommandId(),
      setId,
      version: preview.version,
    });
    if (ok) finish(preview);
    else setInvalid(true);
  };
  useEffect(() => {
    const read = host.client.libraryNativeStatus;
    if (!applied || !same || !read || !mutation.live) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let attempts = 0;
    const poll = async () => {
      const response = await read(controller.signal).catch(() => undefined);
      if (controller.signal.aborted) return;
      if (response) setStatus(response);
      const pending = applied.changes.some((row) => switchOutcome(row, setId, response) === "unverified");
      if (pending && attempts++ < 3) timer = setTimeout(poll, 500 * attempts);
    };
    timer = setTimeout(poll, refresh ? 0 : 430);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [same, applied, host.client, refresh, setId, mutation.live]);
  return (
    <div className="lib-config">
      <div className="lib-config-body">
        {applied && same ? (
          <div role="status" className="notice">
            {t("library.config.active", { name: name(setId) })}
          </div>
        ) : null}
        {!same ? (
          <p role="alert">{t("library.bulk.reviewAgain")}</p>
        ) : !mutation.live ? (
          <p>{t("library.offline")}</p>
        ) : !preview ? (
          <ReviewState error={error} retry={reload} />
        ) : (
          <>
            <div className="lib-config-file">
              <strong>
                {name(preview.from)} → {name(preview.to)}
              </strong>
              <span>{t("library.preview.scopeAll")}</span>
            </div>
            {!preview.changes.length ? <p>{t("library.config.noDelta")}</p> : null}
            {preview.changes.map((row, i) => {
              const a = targets.get(row.executor);
              const effect = applied ? switchOutcome(row, setId, status) : row.state;
              return (
                <section
                  className="lib-config-impact"
                  key={JSON.stringify([row.executor, row.workspaceId, row.file, i])}
                >
                  <div className="lib-config-file">
                    <strong>
                      {a ? <ExecLogo executor={a.logo} /> : null}
                      {a?.name ?? row.executor} · {row.workspaceName ?? (row.workspaceId || t("library.scope.global"))}
                    </strong>
                    <span data-warning={effect === "conflict" || effect === "unverified" || undefined}>
                      {t(effectLabels[effect])}
                    </span>
                  </div>
                  {row.file ? <code>{row.file}</code> : null}
                  {row.addenda?.length ? (
                    <span>
                      {t("library.instr.addenda")} · {row.addenda.join(" · ")}
                    </span>
                  ) : null}
                  {row.removed.map((x) => (
                    <div className="is-remove" key={x}>
                      − {x}
                    </div>
                  ))}
                  {row.added.map((x) => (
                    <div className="is-add" key={x}>
                      + {x}
                    </div>
                  ))}
                </section>
              );
            })}
          </>
        )}
        {!mutation.problem?.unresolved && stale ? (
          <div className="notice" role="alert">
            {t("library.bulk.reviewAgain")}
          </div>
        ) : (
          <LibraryError
            mutation={mutation}
            done={() => {
              if (preview) finish(preview);
            }}
          />
        )}
      </div>
      <div className="dlg-f">
        <span className="lib-config-note">{t("library.preview.note")}</span>
        {applied && same ? (
          <button type="button" className="btn" disabled={!mutation.live} onClick={() => setRefresh((v) => v + 1)}>
            {t("right.refresh")}
          </button>
        ) : null}
        <button type="button" className="btn" disabled={mutation.busy || unresolved} onClick={close}>
          {t(applied ? "common.close" : "common.cancel")}
        </button>
        {!applied ? (
          stale && !mutation.problem?.unresolved ? (
            <button
              type="button"
              className="btn"
              disabled={!same}
              onClick={() => {
                mutation.clearRejected();
                setInvalid(false);
                reload();
              }}
            >
              {t("right.refresh")}
            </button>
          ) : (
            <button
              type="button"
              className="btn primary"
              disabled={!preview || mutation.locked || !same}
              onClick={() => void apply()}
            >
              {t("library.bulk.apply")}
            </button>
          )
        ) : null}
      </div>
    </div>
  );
}
