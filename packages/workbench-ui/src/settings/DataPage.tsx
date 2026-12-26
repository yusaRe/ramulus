// Settings › Sync & data: unified home for cross-device preference sync,
// local preference snapshot export/import/reset, ChatGPT/Claude import, encrypted Host backups, and scheduled backups.
import { type ChangeEvent, useRef, useState } from "react";
import { formatUserError } from "../errors.ts";
import { useHostTree } from "../host.tsx";
import { useLocale, useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { isCloudE2eePreferencesActive, useCloudAccountState } from "../model/use-cloud-account.ts";
import { isNightlyDistribution } from "../model/use-cloud-e2ee-sync.ts";
import {
  applyPortablePrefs,
  pauseForReview,
  resolvePreferencesSyncTarget,
  syncPreferencesNow,
} from "../model/use-prefs-sync.ts";
import { isRemoteOnlyPlatform } from "../platform.ts";
import { saveClientFile } from "../platform-io.ts";
import { useShell } from "../shell/context.ts";
import {
  applySyncedPrefs,
  type BrowserSettings,
  defaultPrefs,
  exportPreferencesBundle,
  type Prefs,
  parsePreferencesBundle,
  SYNCED_PREF_KEYS,
  useUi,
} from "../state/ui-store.ts";
import { Disclosure } from "../ui/Disclosure.tsx";
import { CloudSyncCard } from "./CloudSyncCard.tsx";
import { PageHead, Row, Seg, SetSection } from "./controls.tsx";
import { DataSettingsSection } from "./DataSettingsSection.tsx";
import {
  applyPreferenceImport,
  canUndoImport,
  groupTitles,
  type PreferencePreview,
  previewPreferences,
  undoPreferenceImport,
} from "./preference-import.ts";
import { SettingsAccessSection } from "./SettingsAccessSection.tsx";

function displayChange(value: unknown) {
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  return text?.length > 2048 ? `${text.slice(0, 2048)}…` : text;
}

export function DataPage() {
  const api = useShell();
  const t = useT();
  const locale = useLocale();
  const prefs = useUi((s) => s.prefs);
  const connection = useHostTree((s) => s.connection);
  const hostInfo = useHostTree((s) => s.host);
  const hostSources = useHostTree((s) => s.hostSources);
  const cloudAcct = useCloudAccountState();
  const nightly = isNightlyDistribution(api.platform);
  const e2eePrefsManaged = (nightly || cloudAcct.syncState === "unlocked") && isCloudE2eePreferencesActive(nightly);
  const syncTarget = resolvePreferencesSyncTarget(
    { connection, host: hostInfo, hostSources },
    prefs.syncHostId,
    nightly,
  );
  const live = syncTarget.live;
  const syncHostLabel = syncTarget.hostName ?? "Host";
  const remoteSyncCandidates =
    hostSources && (nightly || !hostSources.some((s) => s.local)) ? hostSources.filter((s) => s.enabled) : [];
  const allowSharing = syncTarget.supportsContinuousSync && (!nightly || !!api.host.client.patchPreferences);
  const isRemoteOnly = isRemoteOnlyPlatform(api.platform);
  const hasLocalHost = !isRemoteOnly && (!hostSources || hostSources.some((s) => s.local));
  const importInputRef = useRef<HTMLInputElement>(null);
  const [syncing, setSyncing] = useState(false);
  const [preferenceImport, renderPreview] = useState<PreferencePreview | null>(null);
  // A native event bridge can deliver the final switch click and Apply in one React batch.
  const latestPreview = useRef<PreferencePreview | null>(null);
  const setPreferenceImport = (next: PreferencePreview | null) => {
    latestPreview.current = next;
    renderPreview(next);
  };
  const [preferenceImportUndo, setPreferenceImportUndo] = useState(() => canUndoImport(api.ui));
  const [readingFile, setReadingFile] = useState(false);

  const setPrefs = (patch: Partial<Prefs>) => api.ui.getState().set((s) => ({ prefs: { ...s.prefs, ...patch } }));

  const confirmSharing = async () => {
    const hostId = syncTarget.hostId;
    const getPreferences = api.host.client.getPreferences;
    if (!hostId || !live || syncing || !allowSharing || !getPreferences) return;
    setSyncing(true);
    try {
      const before = api.ui.getState().prefs;
      const read = () => getPreferences(undefined, { hostId });
      const remote = await read();
      const incoming = remote ? applyPortablePrefs(before, remote, syncTarget.scope) : before;
      const changed = previewPreferences(api.ui, syncHostLabel, incoming, null);
      const selected = new Intl.ListFormat(locale).format(changed.selected.map((key) => t(groupTitles[key])));
      const accepted = await api.overlays.confirm({
        title: t("set.sync.enable"),
        body: (
          <>
            {t("set.sync.shareBothWays", { host: syncHostLabel })}
            {selected ? (
              <>
                <br />
                {t("set.sync.takeHost", { groups: selected })}
              </>
            ) : null}
          </>
        ),
        ok: t("cloudSync.nightlySyncNow"),
      });
      if (!accepted) return;
      const fresh = await read();
      const current = api.ui.getState().prefs;
      const active = resolvePreferencesSyncTarget(api.host.getState(), current.syncHostId, true);
      if (
        !active.live ||
        !active.supportsContinuousSync ||
        active.hostId !== hostId ||
        current !== before ||
        isCloudE2eePreferencesActive(true) ||
        (remote?.revision ?? 0) !== (fresh?.revision ?? 0)
      ) {
        api.overlays.toast(t("set.backup.importChanged"), { kind: "err" });
        return;
      }
      // This approval only applies to the exact Host and revision that were shown.
      const stamp = Math.max(incoming.prefsUpdatedAt, Date.now());
      setPrefs({
        ...incoming,
        syncEnabled: true,
        syncHostId: hostId,
        prefsSyncHostId: hostId,
        prefsSyncRevision: remote?.revision ?? 0,
        prefsSyncAcknowledgedAt: stamp,
        prefsUpdatedAt: stamp,
        prefsSyncNeedsReview: false,
      });
    } catch (err) {
      api.overlays.toast(t("set.sync.failed", { message: formatUserError(err, t) }), { kind: "err" });
    } finally {
      setSyncing(false);
    }
  };

  const handleSyncNow = async () => {
    if (syncing) return;
    setSyncing(true);
    try {
      const result = await syncPreferencesNow(api.host, api.ui, api.platform);
      if (result === "review") return;
      api.overlays.toast(t("set.sync.done"), { kind: "ok" });
    } catch (err) {
      if (nightly && api.ui.getState().prefs.syncHostId === syncTarget.hostId) pauseForReview(api.ui);
      api.overlays.toast(t("set.sync.failed", { message: formatUserError(err, t) }), {
        kind: "err",
      });
    } finally {
      setSyncing(false);
    }
  };

  const handleExport = () => {
    const bundle = exportPreferencesBundle(api.ui.getState().prefs, api.ui.getState().browserData.settings);
    const json = JSON.stringify(bundle, null, 2);
    const stamp = new Date().toISOString().slice(0, 10);
    void saveClientFile(
      {
        filename: `ramulus-preferences-${stamp}.json`,
        text: json,
        mimeType: "application/json;charset=utf-8",
      },
      api.platform,
    );
    api.overlays.toast(t("set.backup.exportDone"), { kind: "ok" });
  };

  const stagePreferenceImport = (
    source: string,
    incoming: Prefs,
    browserSettings: BrowserSettings | null,
    skipped: string[] = [],
  ) => {
    setPreferenceImport(previewPreferences(api.ui, source, incoming, browserSettings, skipped));
  };

  const handleImportFile = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file || readingFile) return;
    setPreferenceImport(null);
    setReadingFile(true);
    try {
      const text = await file.text();
      const { prefs, browserData } = api.ui.getState();
      const parsed = parsePreferencesBundle(text, prefs, browserData.settings);
      if (!parsed) {
        api.overlays.toast(t("set.backup.importInvalid"), { kind: "err" });
        return;
      }
      stagePreferenceImport(file.name, parsed.prefs, parsed.browserSettings, parsed.skippedFields);
    } catch {
      api.overlays.toast(t("set.backup.importInvalid"), { kind: "err" });
    } finally {
      setReadingFile(false);
    }
  };

  const handleImportFromHostOnce = async () => {
    if (!api.host.client.getPreferences || !syncTarget.live || syncing) return;
    setSyncing(true);
    try {
      const remote = await api.host.client.getPreferences(
        undefined,
        syncTarget.hostId ? { hostId: syncTarget.hostId } : undefined,
      );
      if (!remote) {
        api.overlays.toast(t("set.sync.importOnceEmpty"), { kind: "info" });
        return;
      }
      const currentPrefs = api.ui.getState().prefs;
      const incomingPrefs = applySyncedPrefs(currentPrefs, remote, syncTarget.scope);
      const supportedKeys = new Set<string>(SYNCED_PREF_KEYS);
      const skipped = Object.keys(remote.data ?? {}).filter((key) => !supportedKeys.has(key));
      stagePreferenceImport(t("set.sync.importOnceSource", { host: syncHostLabel }), incomingPrefs, null, skipped);
    } catch (err) {
      api.overlays.toast(t("set.sync.importOnceFailed", { message: formatUserError(err, t) }), { kind: "err" });
    } finally {
      setSyncing(false);
    }
  };

  const handleApplyPreferenceImport = () => {
    if (!latestPreview.current?.selected.length) return;
    const applied = applyPreferenceImport(api.ui, latestPreview.current);
    setPreferenceImport(null);
    setPreferenceImportUndo(canUndoImport(api.ui));
    api.overlays.toast(t(applied ? "set.backup.importDone" : "set.backup.importChanged"), {
      kind: applied ? "ok" : "err",
    });
  };

  const handleUndoPreferenceImport = () => {
    const complete = undoPreferenceImport(api.ui);
    setPreferenceImportUndo(false);
    api.overlays.toast(t(complete ? "set.backup.importUndone" : "set.backup.importPartial"), {
      kind: complete ? "ok" : "info",
    });
  };

  const handleResetAll = async () => {
    const ok = await api.overlays.confirm({
      title: t("set.backup.resetAllTitle"),
      body: t("set.backup.resetAllBody"),
      ok: t("set.backup.resetAll"),
      danger: true,
    });
    if (!ok) return;
    api.ui.getState().set(() => ({
      prefs: {
        ...defaultPrefs(api.platform.kind === "desktop" && !!api.platform.window?.translucency),
        prefsUpdatedAt: Date.now(),
      },
    }));
    api.overlays.toast(t("set.backup.resetAllDone"), { kind: "ok" });
  };

  return (
    <>
      <PageHead title={t("set.data")} lead={t("set.data.lead")} />

      <div className="set-section">
        <CloudSyncCard />
      </div>

      <SettingsAccessSection />
      <SetSection setting="set.sync.section" title={t("set.sync.section")}>
        {e2eePrefsManaged ? (
          <Row setting="set.sync.enable" title={t("set.sync.enable")} sub={t("set.sync.managedByCloudSub")}>
            <span className="set-status ok">{t("cloudSync.unlockedBadge")}</span>
          </Row>
        ) : (
          <>
            <Row
              setting="set.sync.enable"
              title={t("set.sync.enable")}
              sub={
                nightly && prefs.prefsSyncNeedsReview
                  ? t("set.sync.reviewChanges", { host: syncHostLabel })
                  : !allowSharing
                    ? t("set.sync.compatImportOnlySub", { host: syncHostLabel })
                    : prefs.syncEnabled
                      ? `${t("set.sync.enableSub")} · ${
                          live
                            ? t("set.sync.statusLive", { host: syncHostLabel })
                            : t("set.sync.statusLocal", { host: syncHostLabel })
                        }`
                      : t("set.sync.enableSub")
              }
            >
              {prefs.syncEnabled && syncTarget.supportsContinuousSync ? (
                <button
                  type="button"
                  className="btn xs"
                  disabled={
                    !live ||
                    !syncTarget.supportsContinuousSync ||
                    syncing ||
                    (!api.host.client.patchPreferences && !api.host.client.updatePreferences)
                  }
                  onClick={() => void handleSyncNow()}
                >
                  <Icon name="reload" cls="xs" />
                  {t("set.sync.now")}
                </button>
              ) : null}
              <button
                type="button"
                className="switch"
                role="switch"
                aria-label={t("set.sync.enable")}
                aria-checked={prefs.syncEnabled}
                disabled={
                  !prefs.syncEnabled &&
                  (!allowSharing || (nightly && (syncing || !live || !api.host.client.getPreferences)))
                }
                onClick={() => {
                  if (!allowSharing && !prefs.syncEnabled) return;
                  if (nightly && !prefs.syncEnabled) {
                    void confirmSharing();
                    return;
                  }
                  const nextEnabled = !prefs.syncEnabled;
                  setPrefs({
                    syncEnabled: nextEnabled,
                    ...(nextEnabled && !prefs.syncHostId && syncTarget.shouldPinHostId
                      ? { syncHostId: syncTarget.shouldPinHostId }
                      : {}),
                  });
                }}
              />
            </Row>
            {remoteSyncCandidates.length > 0 || (nightly && syncTarget.hostId) ? (
              <Row
                setting="set.sync.importOnce"
                title={t("set.sync.importOnce")}
                sub={t("set.sync.importOnceSub", { host: syncHostLabel })}
              >
                <button
                  type="button"
                  className="btn xs"
                  disabled={!live || syncing || !api.host.client.getPreferences}
                  onClick={() => void handleImportFromHostOnce()}
                >
                  <Icon name="importData" cls="xs" />
                  {syncing ? t("set.sync.importOnceLoading") : t("set.sync.importOnceCta")}
                </button>
              </Row>
            ) : null}
            {remoteSyncCandidates.length > 1 ||
            (nightly &&
              remoteSyncCandidates.length > 0 &&
              !remoteSyncCandidates.some((s) => (s.host?.id ?? s.key) === syncTarget.hostId)) ? (
              <Row setting="set.sync.host" title={t("set.sync.host")} sub={t("set.sync.hostSub")}>
                <Seg<string>
                  label={t("set.sync.host")}
                  value={syncTarget.hostId ?? ""}
                  options={remoteSyncCandidates.map((src) => [
                    src.host?.id ?? src.key,
                    src.alias ?? src.name ?? src.host?.name ?? src.key,
                  ])}
                  onChange={(hostId) => {
                    if (hostId === syncTarget.hostId) return;
                    setPreferenceImport(null);
                    setPrefs({
                      syncHostId: hostId,
                      prefsSyncRevision: 0,
                      prefsSyncHostId: null,
                      ...(nightly
                        ? { syncEnabled: false, prefsSyncAcknowledgedAt: 0, prefsSyncNeedsReview: false }
                        : {}),
                    });
                  }}
                />
              </Row>
            ) : null}
          </>
        )}
      </SetSection>

      <SetSection setting="set.backup.localTools" title={t("set.backup.localTools")}>
        <Row setting="set.backup.export" title={t("set.backup.export")} sub={t("set.backup.exportSub")}>
          <button type="button" className="btn sm" onClick={handleExport}>
            <Icon name="download" cls="xs" />
            {t("set.backup.exportBtn")}
          </button>
        </Row>
        <Row setting="set.backup.import" title={t("set.backup.import")} sub={t("set.backup.importSub")}>
          <button
            type="button"
            className="btn sm"
            disabled={readingFile}
            aria-busy={readingFile}
            onClick={() => importInputRef.current?.click()}
          >
            <Icon name="importData" cls="xs" />
            {t("set.backup.importBtn")}
          </button>
        </Row>
        {preferenceImport ? (
          <section className="set-import-preview" aria-label={t("set.backup.importReview")}>
            <Row title={t("set.backup.importReview")} sub={<bdi>{preferenceImport.source}</bdi>}>
              <button type="button" className="btn xs ghost" onClick={() => setPreferenceImport(null)}>
                {t("common.cancel")}
              </button>
            </Row>
            {preferenceImport.skipped.length > 0 ? (
              <div className="set-note" role="status">
                {t("set.backup.importSkipped", {
                  fields: new Intl.ListFormat(locale).format(preferenceImport.skipped),
                })}
              </div>
            ) : null}
            {preferenceImport.changes.size === 0 ? (
              <div className="set-note" role="status">
                {t("genui.kit.noChanges")}
              </div>
            ) : (
              <>
                {[...preferenceImport.changes].map(([id, changes]) => {
                  const checked = preferenceImport.selected.includes(id);
                  const label = t(groupTitles[id]);
                  return (
                    <Row
                      key={id}
                      title={label}
                      extra={
                        <Disclosure summary={t("set.backup.importChanges", { count: changes.length })}>
                          {changes.map(({ key, before, after }) => (
                            <div className="pref-change" key={key}>
                              <code>{key}</code>
                              <div>
                                {t("genui.kit.before")}
                                <pre>{displayChange(before)}</pre>
                              </div>
                              <div>
                                {t("genui.kit.after")}
                                <pre>{displayChange(after)}</pre>
                              </div>
                            </div>
                          ))}
                        </Disclosure>
                      }
                    >
                      <button
                        type="button"
                        className="switch"
                        role="switch"
                        aria-checked={checked}
                        aria-label={label}
                        onClick={() => {
                          const active = latestPreview.current;
                          if (!active) return;
                          setPreferenceImport({
                            ...active,
                            selected: active.selected.includes(id)
                              ? active.selected.filter((group) => group !== id)
                              : [...active.selected, id],
                          });
                        }}
                      />
                    </Row>
                  );
                })}
                <div className="set-import-preview-actions">
                  <button
                    type="button"
                    className="btn sm primary"
                    disabled={!preferenceImport.selected.length}
                    onClick={handleApplyPreferenceImport}
                  >
                    <Icon name="check" cls="xs" />
                    {t("set.backup.importConfirm")}
                  </button>
                </div>
              </>
            )}
          </section>
        ) : null}
        {preferenceImportUndo ? (
          <Row title={t("set.backup.importUndo")} sub={t("set.backup.importUndoHint")}>
            <button type="button" className="btn xs" onClick={handleUndoPreferenceImport}>
              {t("common.undo")}
            </button>
          </Row>
        ) : null}
        <Row setting="set.backup.resetAll" title={t("set.backup.resetAll")} sub={t("set.backup.resetAllSub")}>
          <button type="button" className="btn sm danger" onClick={() => void handleResetAll()}>
            <Icon name="reset" cls="xs" />
            {t("set.backup.resetAll")}
          </button>
        </Row>
      </SetSection>
      <input
        ref={importInputRef}
        type="file"
        accept=".json,application/json"
        style={{ display: "none" }}
        onChange={(e) => void handleImportFile(e)}
      />

      {hasLocalHost ? (
        <DataSettingsSection />
      ) : (
        <div className="set-note" role="note">
          <Icon name="info" cls="sm" />
          <span>{t("set.data.remoteOnlyNote")}</span>
        </div>
      )}
    </>
  );
}
