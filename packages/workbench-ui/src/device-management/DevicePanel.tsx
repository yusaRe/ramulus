import { HostRequestError, newCommandId } from "@ramulus/client";
import { type ManagementRequest, type ManagementResult, type ManagementTask, taskDomain } from "@ramulus/core";
import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { useLocale, useT } from "../i18n.tsx";
import { useShell } from "../shell/context.ts";
import { Disclosure } from "../ui/Disclosure.tsx";
import { useDialogDismiss } from "../ui/overlays.tsx";
import { WizardFooter, WizardHead, WizardSection, WizardStep } from "../ui/Wizard.tsx";
import { useDeviceAccess } from "./access.ts";
import { DeviceResources } from "./DeviceResources.tsx";
import { Activity, message, TimeLeft, useNow } from "./shared.tsx";

type Props = {
  hostId?: string | undefined;
  task?: ManagementTask | undefined;
  section?: string | undefined;
  saved?: (() => void) | undefined;
};
export function openManagement(api: ReturnType<typeof useShell>, props: Props = {}) {
  api.overlays.dialog((close) => <DevicePanel {...props} close={close} />, {
    title: api.t("management.title"),
    cls: "wiz",
  });
}
export function AccessButton({ hostId }: Props) {
  const api = useShell();
  const t = useT();
  return (
    <button type="button" className="btn sm" onClick={() => openManagement(api, { hostId })}>
      {t("management.access")}
    </button>
  );
}

type Access = ReturnType<typeof useDeviceAccess>;

export function DevicePanel(props: Props & { close?: () => void }) {
  const t = useT();
  const access = useDeviceAccess(props.hostId);
  const locale = useLocale();
  const [target] = useState(() => access.source?.key);
  const moved = !!props.close && target !== access.source?.key;
  const { trust, state } = access;
  const sectionAllowed =
    !props.section ||
    trust?.domains.includes("inventory") ||
    (props.section === "files"
      ? trust?.domains.includes("instructions")
      : (props.section === "plugins" || props.section === "market") && trust?.domains.includes("install"));
  const permitted =
    trust && !moved && sectionAllowed && (!props.task || trust.domains.includes(taskDomain(props.task)));
  const explanation =
    state === "loading" ? "loading" : state === "unsupported" ? "legacy" : state === "ready" ? "scope" : state;
  return (
    <div className={props.close ? "wiz-form" : "device-section"}>
      <WizardStep stepKey={trust?.revision ?? state}>
        <WizardHead
          title={t("management.from", { host: access.name })}
          sub={
            moved
              ? t("management.changed")
              : permitted
                ? access.grant?.name
                : t(`management.${explanation}`, { host: access.name })
          }
        />
        {props.close && access.grant && !props.task && !moved ? (
          <Disclosure variant="section" summary={t("host.permissionScope")}>
            <div className="device-stack">
              <p>
                {access.grant.name} ·{" "}
                {new Intl.ListFormat(locale).format(access.grant.capabilities.map((c) => t(`host.cap.${c}`)))}
              </p>
              {trust ? (
                <>
                  <p>{new Intl.ListFormat(locale).format(trust.domains.map((d) => t(`management.${d}`)))}</p>
                  <p className="dim">
                    {t("management.until", { date: new Date(trust.expiresAt).toLocaleString(locale) })}
                  </p>
                </>
              ) : access.grant.scope !== "full" ||
                !access.grant.capabilities.includes("admin") ||
                !access.grant.capabilities.includes("operate") ? (
                <p>{t("management.limited")}</p>
              ) : null}
            </div>
          </Disclosure>
        ) : null}
        {permitted && trust && access.client?.deviceManagement ? (
          <TrustedPanel {...props} access={access} key={trust.revision} />
        ) : !moved && access.refresh && (state === "offline" || state === "ready") ? (
          <button className="btn sm" type="button" onClick={() => void access.refresh?.()}>
            {t("management.refresh")}
          </button>
        ) : null}
      </WizardStep>
      {props.close ? <WizardFooter onCancel={props.close} cancelLabel={t("common.close")} /> : null}
    </div>
  );
}
function canVerify() {
  return (
    window.isSecureContext &&
    typeof PublicKeyCredential !== "undefined" &&
    typeof PublicKeyCredential.parseCreationOptionsFromJSON === "function" &&
    typeof PublicKeyCredential.parseRequestOptionsFromJSON === "function" &&
    typeof PublicKeyCredential.prototype.toJSON === "function"
  );
}
async function proof(options: Record<string, unknown>, register: boolean, signal: AbortSignal) {
  const credential = register
    ? await navigator.credentials.create({
        publicKey: PublicKeyCredential.parseCreationOptionsFromJSON(
          options as unknown as PublicKeyCredentialCreationOptionsJSON,
        ),
        signal,
      })
    : await navigator.credentials.get({
        publicKey: PublicKeyCredential.parseRequestOptionsFromJSON(
          options as unknown as PublicKeyCredentialRequestOptionsJSON,
        ),
        signal,
      });
  if (!(credential instanceof PublicKeyCredential)) throw new DOMException();
  return { ...credential.toJSON() };
}

export type SendManagement = (request: ManagementRequest["request"]) => Promise<ManagementResult>;
interface Pending {
  task: ManagementTask;
  result: ManagementResult;
  index: number;
}
function TrustedPanel({
  access,
  task,
  section,
  close,
  saved,
}: Props & { access: Access; close?: (() => void) | undefined }) {
  const api = useShell();
  const t = useT();
  const { client, trust, refresh } = access;
  const revision = trust?.revision;
  const execute = client?.deviceManagement;
  const [session] = useState(newCommandId);
  const [status, setStatus] = useState<ManagementResult>();
  const [review, setReview] = useState<Pending>();
  const [unknown, setUnknown] = useState<{ id: string; index: number; review: Pending }>();
  const [enrollmentNeeded, setEnrollmentNeeded] = useState(false);
  const [approval, setApproval] = useState<ManagementResult>();
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [updated, setUpdated] = useState(0);
  const [disable, setDisable] = useState(false);
  const controller = useRef(new AbortController());
  const needsEnd = useRef(false);
  const lock = useRef(false);
  const expiresAt = review?.result.expiresAt ?? approval?.expiresAt;
  const now = useNow(Boolean(expiresAt));
  const expired = !!expiresAt && now >= expiresAt;
  const send = useCallback<SendManagement>(
    async (request) => {
      if (!revision || !execute) throw new DOMException();
      const signal = controller.current.signal;
      signal.throwIfAborted();
      const result = await execute({ session, revision, request }, signal);
      signal.throwIfAborted();
      return result;
    },
    [session, revision, execute],
  );
  useDialogDismiss(() => Boolean(close && busy));
  useLayoutEffect(() => {
    const active = new AbortController();
    controller.current = active;
    if (!section || trust?.domains.some((d) => d === "install" || d === "instructions"))
      void send({ kind: "status" }).then(setStatus, (e) => {
        if (!active.signal.aborted) setNote(message(e, t));
      });
    return () => {
      active.abort();
      if (needsEnd.current && revision && execute)
        void execute({ session, revision, request: { kind: "end" } }).catch(() => {});
    };
  }, [send, execute, session, revision, t, section, trust?.domains]);
  useEffect(() => {
    if (!approval) return;
    let active = true;
    const timer = setInterval(() => {
      void send({ kind: "status" }).then(
        (next) => {
          if (!active) return;
          if (next.origin || next.id !== approval.id) {
            setStatus(next);
            setApproval(undefined);
            needsEnd.current = false;
            setNote(t(next.origin ? "management.approved" : "management.rejected"));
          }
        },
        () => {},
      );
    }, 3000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [approval, send, t]);
  const run = async (work: () => Promise<void>) => {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setNote("");
    try {
      await work();
    } catch (error) {
      if (!controller.current.signal.aborted) {
        if (error instanceof HostRequestError && error.code === "management_enroll") setEnrollmentNeeded(true);
        setNote(message(error, t));
        void refresh?.();
      }
    } finally {
      lock.current = false;
      setBusy(false);
    }
  };
  const stop = async () => {
    await send({ kind: "end" });
    needsEnd.current = false;
    setReview(undefined);
    setApproval(undefined);
  };
  const register = () =>
    run(async () => {
      needsEnd.current = true;
      const result = await send({ kind: "register", origin: location.origin });
      if (!result.id || !result.options) throw new DOMException();
      const credential = await proof(result.options, true, controller.current.signal);
      setApproval(await send({ kind: "enroll", id: result.id, credential }));
    });
  const preview = (task: ManagementTask) =>
    run(async () => {
      needsEnd.current = true;
      const result = await send({
        kind: "preview",
        task,
        extended: task.kind === "instructions" && task.files.length > 1,
      });
      setReview({ task, result, index: 0 });
    });
  // A direct switch opens a review. Only an explicit confirmation sends an apply request.
  const initialReview = useEffectEvent((value: ManagementTask) => void preview(value));
  useEffect(() => {
    if (task?.kind !== "defaults" && task?.kind !== "group") return;
    let active = true;
    queueMicrotask(() => {
      if (active) initialReview(task);
    });
    return () => {
      active = false;
    };
  }, [task]);
  const finish = () => {
    needsEnd.current = false;
    setReview(undefined);
    setUnknown(undefined);
    setUpdated((n) => n + 1);
    api.overlays.toast(t("management.completed"), { kind: "ok" });
    saved?.();
    if (task) close?.();
    else void send({ kind: "status" }).then(setStatus, () => {});
  };
  const check = async ({ id, index, review }: { id: string; index: number; review: Pending }) => {
    const { receipt } = await send({ kind: "receipt", id, index });
    if (receipt?.result === "completed") {
      if (review.result.preview?.[index + 1]) {
        const sessionStatus = await send({ kind: "status" });
        setUnknown(undefined);
        if (sessionStatus.id === id && sessionStatus.expiresAt) {
          setReview({ ...review, index: index + 1, result: { ...review.result, expiresAt: sessionStatus.expiresAt } });
          setNote(t("management.completed"));
        } else {
          setNote(t("management.partial", { count: index + 1 }));
          setUpdated((n) => n + 1);
        }
        return;
      }
      finish();
      return;
    }
    if (receipt?.result === "failed") {
      setUnknown(undefined);
      setNote(t("management.failed"));
      return;
    }
    setNote(t("management.unknown"));
  };
  const apply = () =>
    run(async () => {
      if (!review?.result.id || expired) return;
      const { index, result } = review;
      const id = review.result.id;
      const credential =
        result.options && !index ? await proof(result.options, false, controller.current.signal) : undefined;
      try {
        const answer = await send({ kind: "apply", id, index, ...(credential && { credential }) });
        if (answer.receipt?.result !== "completed") throw new Error();
        if (answer.expiresAt && result.preview?.[index + 1]) {
          setReview({ ...review, index: index + 1, result: { ...result, expiresAt: answer.expiresAt } });
          setNote(t("management.completed"));
        } else finish();
      } catch (error) {
        setReview(undefined);
        if (controller.current.signal.aborted) return;
        if (
          error &&
          typeof error === "object" &&
          "code" in error &&
          ["management_expired", "management_verification", "preview_changed", "management_forbidden"].includes(
            String(error.code),
          )
        )
          throw error;
        const pending = { id, index, review };
        setUnknown(pending);
        await check(pending);
      }
    });
  const supported = canVerify() && (!status?.origin || status.origin === location.origin);
  const needsKey = section
    ? section === "files"
      ? trust?.domains.includes("instructions")
      : section !== "connectors" && trust?.domains.includes("install")
    : task
      ? task.kind !== "group" && (task.kind !== "defaults" || enrollmentNeeded)
      : trust?.domains.some((d) => d !== "inventory");
  const verify = !!review?.result.options && !review.index;
  const item = review?.result.preview?.[review.index];
  return (
    <div className="device-stack" aria-busy={busy}>
      {note ? <p role="status">{note}</p> : null}
      {unknown ? (
        <WizardSection title={t("management.unknown")}>
          <div className="device-row">
            <code>{unknown.id.slice(0, 8)}</code>
            <button type="button" className="btn" disabled={busy} onClick={() => void run(() => check(unknown))}>
              {t("management.check")}
            </button>
          </div>
        </WizardSection>
      ) : review && item ? (
        <WizardSection
          title={t(`management.${review.task.kind}`)}
          aside={expiresAt ? <TimeLeft until={expiresAt} /> : null}
        >
          <div className="device-stack">
            {review.task.kind !== "defaults" &&
              review.result.preview?.map((row, n) => (
                <div className="device-row" key={row.version}>
                  <div className="device-value">
                    <strong>{row.target}</strong>
                    <div className="dim">
                      {row.version.slice(0, 12)}{" "}
                      {row.before !== undefined && row.after !== undefined
                        ? t("management.size", { before: row.before, after: row.after })
                        : null}
                    </div>
                  </div>
                  {n < review.index ? <span>{t("management.completed")}</span> : null}
                </div>
              ))}
            {review.task.kind === "defaults" ? (
              <>
                <PolicyChange task={review.task} />
                {item.code ? <p>{t("management.sync")}</p> : null}
              </>
            ) : review.task.kind === "group" ? (
              <p>{review.task.value ?? t("library.scope.dissolve")}</p>
            ) : review.task.kind === "instructions" ? (
              <p>
                {t("management.filesHint")} {review.result.preview?.length !== 1 ? t("management.extended") : ""}
              </p>
            ) : review.task.kind === "history" ? (
              <p>{t("management.historyHint")}</p>
            ) : (
              <>
                {review.task.kind === "toggle" ? (
                  <strong>{t(review.task.disabled ? "management.pause" : "management.enable")}</strong>
                ) : null}
                <p>{t("management.risk")}</p>
                <p>{t("management.activate")}</p>
              </>
            )}
            {verify && !supported ? <p>{t("management.unsupported")}</p> : null}
            <div className="device-row">
              <button type="button" className="btn" disabled={busy} onClick={() => void run(stop)}>
                {t("management.end")}
              </button>
              <button
                type="button"
                className="btn primary"
                disabled={busy || expired || (verify && !supported)}
                onClick={() => void apply()}
              >
                {t(verify ? "management.confirm" : "common.confirm")}{" "}
                {review.result.preview?.length !== 1 ? item.target : null}
              </button>
            </div>
          </div>
        </WizardSection>
      ) : approval ? (
        <WizardSection title={t("management.register")} aside={expiresAt ? <TimeLeft until={expiresAt} /> : null}>
          <div className="device-stack">
            <p>{t("management.pending")}</p>
            {!expired ? <strong className="device-code">{approval.code}</strong> : null}
            <button className="btn" type="button" onClick={() => void run(stop)}>
              {t("common.cancel")}
            </button>
          </div>
        </WizardSection>
      ) : (
        <>
          {task ? (
            <WizardSection title={t(`management.${task.kind}`)}>
              <div className="device-row">
                {task.kind === "history" ? <p className="device-value">{t("management.historyHint")}</p> : null}
                <button className="btn primary" type="button" disabled={busy} onClick={() => void preview(task)}>
                  {t("management.preview")}
                </button>
              </div>
            </WizardSection>
          ) : null}
          {!task ? (
            <DeviceResources
              access={access}
              send={send}
              section={section}
              preview={preview}
              updated={updated}
              busy={busy}
            />
          ) : null}
          {needsKey && status ? (
            <WizardSection title={t("management.register")}>
              <div className="device-row">
                <p className="device-value">
                  {!supported
                    ? t("management.unsupported")
                    : status.origin
                      ? t("management.registered", { origin: status.origin })
                      : t("management.registerHint")}
                </p>
                {supported && !status.origin ? (
                  <button
                    className="btn"
                    type="button"
                    disabled={busy || (status.mutedUntil ?? 0) > Date.now()}
                    onClick={() => void register()}
                  >
                    {t("management.register")}
                  </button>
                ) : null}
              </div>
            </WizardSection>
          ) : null}
          {!task && !section ? (
            <>
              <Activity log={status?.log} />
              <div className="device-row">
                <button className="btn sm" type="button" disabled={busy} onClick={() => setDisable(!disable)}>
                  {t(disable ? "common.cancel" : "management.disable")}
                </button>
                {disable ? (
                  <button
                    className="btn danger"
                    type="button"
                    disabled={busy}
                    onClick={() =>
                      void run(async () => {
                        await send({ kind: "disable" });
                        await refresh?.();
                      })
                    }
                  >
                    {t("common.confirm")}
                  </button>
                ) : null}
              </div>
            </>
          ) : null}
        </>
      )}
    </div>
  );
}

function PolicyChange({ task: { expected, value } }: { task: Extract<ManagementTask, { kind: "defaults" }> }) {
  const t = useT();
  const on = expected.disabled.filter((id) => !value.disabled.includes(id));
  const off = value.disabled.filter((id) => !expected.disabled.includes(id));
  return (
    <>
      {value.enabled !== expected.enabled ? (
        <p>
          {t("library.builtin.masterToggle")} · {t(value.enabled ? "management.enable" : "management.pause")}
        </p>
      ) : null}
      {on.length ? (
        <p>
          {t("management.enable")} · {on.join(", ")}
        </p>
      ) : null}
      {off.length ? (
        <p>
          {t("management.pause")} · {off.join(", ")}
        </p>
      ) : null}
    </>
  );
}
