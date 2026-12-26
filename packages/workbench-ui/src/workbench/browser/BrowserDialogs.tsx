import { useEffect, useId, useMemo, useRef, useState } from "react";
import { formatUserError } from "../../errors.ts";
import { useLocale, useT } from "../../i18n.tsx";
import { Icon, SafeFavicon } from "../../icons.tsx";
import type { DetectedBrowserBrand, DetectedLocalBrowser } from "../../platform.ts";
import type { ShellApi } from "../../shell/api.ts";
import { type BrowserSearchEngine, browserLibrary, updateBrowserLibrary, useUi } from "../../state/ui-store.ts";
import { SurfacePending } from "../../ui/SurfacePending.tsx";
import { WizardOptionCard, WizardOptionGroup, WizardToggleList, WizardToggleRow } from "../../ui/Wizard.tsx";
import {
  displayHost,
  groupHistoryByDate,
  inspectCookieImportInput,
  parseBookmarksHtml,
  parseImportDomains,
  profileIdFromName,
  SEARCH_ENGINES,
} from "./model.ts";

export function openBrowserHistoryDialog(api: ShellApi, profileId: string, onOpenUrl: (url: string) => void) {
  const t = api.t;
  const name =
    profileId === "default"
      ? t("browser.profileDefault")
      : (api.ui.getState().browserData.profiles.find((p) => p.id === profileId)?.name ?? profileId);
  api.overlays.dialog(
    (close) => (
      <HistoryDialogBody
        profileId={profileId}
        api={api}
        onOpenUrl={(u) => {
          close();
          onOpenUrl(u);
        }}
      />
    ),
    {
      title: [t("browser.history"), name].join(" · "),
      cls: "wbb-dlg-wide",
    },
  );
}

function HistoryDialogBody({
  api,
  profileId,
  onOpenUrl,
}: {
  profileId: string;
  api: ShellApi;
  onOpenUrl(url: string): void;
}) {
  const t = useT();
  const locale = useLocale();
  const history = useUi((s) => browserLibrary(s.browserData, profileId).history);
  const [q, setQ] = useState("");

  const filtered = useMemo(() => {
    const needle = q.trim().toLowerCase();
    if (!needle) return history;
    return history.filter((item) => `${item.title} ${item.url}`.toLowerCase().includes(needle));
  }, [history, q]);

  const groups = useMemo(() => groupHistoryByDate(filtered), [filtered]);
  const clearLabel = q.trim() ? t("browser.deleteMatches", { count: filtered.length }) : t("browser.historyClear");

  const bucketLabel = (bucket: "today" | "yesterday" | "week" | "older") =>
    bucket === "today"
      ? t("browser.historyToday")
      : bucket === "yesterday"
        ? t("browser.historyYesterday")
        : bucket === "week"
          ? t("browser.historyWeek")
          : t("browser.historyOlder");

  return (
    <div className="wbb-history-dlg">
      <div className="wbb-history-bar">
        <div className="input-wrap grow">
          <Icon name="search" cls="sm" />
          <input
            type="text"
            value={q}
            placeholder={t("browser.historySearch")}
            aria-label={t("browser.historySearch")}
            onChange={(e) => setQ(e.currentTarget.value)}
          />
        </div>
        {filtered.length > 0 ? (
          <button
            type="button"
            className="btn sm danger"
            onClick={() => {
              void api.overlays
                .confirm({
                  title: clearLabel,
                  body: q.trim() ? q.trim() : t("browser.historyClearConfirm"),
                  ok: clearLabel,
                  danger: true,
                })
                .then((ok) => {
                  if (!ok) return;
                  const removed = new Set(filtered.map((row) => row.url));
                  api.ui.getState().set((s) => ({
                    browserData: updateBrowserLibrary(s.browserData, profileId, {
                      history: browserLibrary(s.browserData, profileId).history.filter(
                        (item) => !removed.has(item.url),
                      ),
                    }),
                  }));
                  api.overlays.toast(t("browser.historyCleared"), { kind: "ok" });
                });
            }}
          >
            {clearLabel}
          </button>
        ) : null}
      </div>

      {groups.length === 0 ? (
        <p className="wbb-dlg-empty">{history.length ? t("sidebar.noMatch", { q }) : t("browser.historyEmpty")}</p>
      ) : (
        <div className="wbb-history-list">
          {groups.map((g) => (
            <section key={g.bucket} className="wbb-history-group">
              <h4>{bucketLabel(g.bucket)}</h4>
              {g.items.map((item) => (
                <div key={item.url} className="wbb-history-row">
                  <button type="button" className="wbb-history-go" onClick={() => onOpenUrl(item.url)}>
                    <span className="wbb-history-ic" aria-hidden="true">
                      {item.favicon ? (
                        <SafeFavicon src={item.favicon} size={15} className="wbb-favicon" />
                      ) : (
                        <Icon name="globe" cls="sm" />
                      )}
                    </span>
                    <span className="grow ell">
                      <b>{item.title || displayHost(item.url)}</b>
                      <small>{item.url}</small>
                    </span>
                    <time className="num">
                      {new Date(item.visitedAt).toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" })}
                    </time>
                  </button>
                  <button
                    type="button"
                    className="ibtn sm"
                    aria-label={t("common.delete")}
                    onClick={() =>
                      api.ui.getState().set((s) => ({
                        browserData: updateBrowserLibrary(s.browserData, profileId, {
                          history: browserLibrary(s.browserData, profileId).history.filter(
                            (row) => row.url !== item.url,
                          ),
                        }),
                      }))
                    }
                  >
                    <Icon name="x" cls="xs" />
                  </button>
                </div>
              ))}
            </section>
          ))}
        </div>
      )}
    </div>
  );
}

const BROWSER_BRAND_META: Record<DetectedBrowserBrand, { glyph: string; tone: string }> = {
  chrome: { glyph: "C", tone: "#2563eb" },
  "chrome-canary": { glyph: "C", tone: "#d97706" },
  "chrome-beta": { glyph: "C", tone: "#0284c7" },
  arc: { glyph: "A", tone: "#7c3aed" },
  dia: { glyph: "D", tone: "#4f46e5" },
  brave: { glyph: "B", tone: "#ea580c" },
  edge: { glyph: "E", tone: "#0d9488" },
  vivaldi: { glyph: "V", tone: "#e11d48" },
  chromium: { glyph: "C", tone: "#475569" },
  firefox: { glyph: "F", tone: "#ea580c" },
};

export interface BrowserImportDialogOptions {
  currentUrl?: string | null;
  onCookiesImported?: () => void;
}

export function openBrowserImportDialog(
  api: ShellApi,
  profileId: string,
  initialTab: "browser" | "cookies" | "bookmarks" = "browser",
  options?: BrowserImportDialogOptions,
) {
  const t = api.t;
  api.overlays.dialog(
    (close) => (
      <ImportDialogBody
        api={api}
        profileId={profileId}
        initialTab={initialTab}
        currentUrl={options?.currentUrl ?? null}
        onCookiesImported={options?.onCookiesImported}
        close={close}
      />
    ),
    {
      title: t("browser.importTitle"),
      sub: t("browser.importSub"),
      cls: "wbb-dlg-import",
    },
  );
}

function ImportDialogBody({
  api,
  profileId,
  initialTab,
  currentUrl,
  onCookiesImported,
  close,
}: {
  api: ShellApi;
  profileId: string;
  initialTab: "browser" | "cookies" | "bookmarks";
  currentUrl: string | null;
  onCookiesImported?: (() => void) | undefined;
  close(): void;
}) {
  const t = useT();
  const nativeBrowser = api.platform.browser;
  const canDetectLocal = Boolean(nativeBrowser?.detectLocalBrowsers && nativeBrowser?.importFromLocalBrowser);

  const [sourceMode, setSourceMode] = useState<"browser" | "file">(
    initialTab === "bookmarks" ? "file" : canDetectLocal ? "browser" : "file",
  );
  const [fileKind, setFileKind] = useState<"cookies" | "bookmarks">(
    initialTab === "bookmarks" ? "bookmarks" : "cookies",
  );
  const [targetProfileId, setTargetProfileId] = useState(profileId);

  // Local desktop browser discovery state
  const [detectedBrowsers, setDetectedBrowsers] = useState<DetectedLocalBrowser[]>([]);
  const [detecting, setDetecting] = useState(canDetectLocal);
  const [selectedBrowserId, setSelectedBrowserId] = useState<DetectedBrowserBrand | null>(null);
  const [selectedSourceProfileId, setSelectedSourceProfileId] = useState<string>("");
  const loginOnly = initialTab === "cookies";
  const [importCookiesFlag, setImportCookiesFlag] = useState(true);
  const [importBookmarksFlag, setImportBookmarksFlag] = useState(!loginOnly);
  const currentHost = useMemo(() => (currentUrl ? displayHost(currentUrl) : ""), [currentUrl]);
  const [scopeMode, setScopeMode] = useState<"current" | "all" | "custom">(
    currentHost ? "current" : loginOnly ? "custom" : "all",
  );
  const [customDomains, setCustomDomains] = useState("");
  const [invalidDomains, setInvalidDomains] = useState(false);
  const domainInput = useRef<HTMLInputElement>(null);
  const domainErrorId = useId();
  const [keychainDenied, setKeychainDenied] = useState(false);

  // File / paste state
  const [rawCookies, setRawCookies] = useState("");
  const [rawBookmarks, setRawBookmarks] = useState("");
  const [headerTargetUrl, setHeaderTargetUrl] = useState(currentUrl || "");
  const [fileName, setFileName] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState(false);

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const importError = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (error) importError.current?.scrollIntoView({ block: "center" });
  }, [error]);

  const profiles = useUi((s) => s.browserData.profiles);
  const activeTargetProfile = profiles.find((p) => p.id === targetProfileId) ?? profiles[0];
  const targetProfileName =
    activeTargetProfile?.id === "default" ? t("browser.profileDefault") : (activeTargetProfile?.name ?? "Default");

  useEffect(() => {
    if (!canDetectLocal || !nativeBrowser?.detectLocalBrowsers) return;
    let cancelled = false;
    setDetecting(true);
    void nativeBrowser
      .detectLocalBrowsers()
      .then((list) => {
        if (cancelled) return;
        setDetectedBrowsers(list);
        const first = list[0];
        if (first) {
          setSelectedBrowserId(first.id);
          const firstProf = first.profiles[0];
          setSelectedSourceProfileId(firstProf?.id ?? "");
          setImportCookiesFlag(loginOnly || (firstProf?.hasCookies ?? true));
          setImportBookmarksFlag(!loginOnly && Boolean(firstProf?.hasBookmarks));
        }
      })
      .catch(() => {
        if (!cancelled) setDetectedBrowsers([]);
      })
      .finally(() => {
        if (!cancelled) setDetecting(false);
      });
    return () => {
      cancelled = true;
    };
  }, [canDetectLocal, loginOnly, nativeBrowser]);

  const selectedBrowser = useMemo(
    () => detectedBrowsers.find((b) => b.id === selectedBrowserId) ?? detectedBrowsers[0] ?? null,
    [detectedBrowsers, selectedBrowserId],
  );
  const selectedSourceProfile = useMemo(
    () =>
      selectedBrowser?.profiles.find((p) => p.id === selectedSourceProfileId) ?? selectedBrowser?.profiles[0] ?? null,
    [selectedBrowser, selectedSourceProfileId],
  );

  const cookiePreview = useMemo(
    () => inspectCookieImportInput(rawCookies, headerTargetUrl || currentUrl || undefined),
    [rawCookies, headerTargetUrl, currentUrl],
  );
  const bookmarkPreview = useMemo(() => parseBookmarksHtml(rawBookmarks), [rawBookmarks]);

  const mergeBookmarks = (incoming: Array<{ url: string; title: string; favicon?: string | null }>) => {
    if (!incoming.length) return;
    const now = Date.now();
    api.ui.getState().set((s) => {
      const library = browserLibrary(s.browserData, targetProfileId);
      const existing = new Set(library.bookmarks.map((b) => b.url));
      const additions = incoming
        .filter((b) => !existing.has(b.url))
        .map((b) => ({ url: b.url, title: b.title, favicon: b.favicon ?? null, addedAt: now }));
      if (!additions.length) return {};
      return {
        browserData: updateBrowserLibrary(s.browserData, targetProfileId, {
          bookmarks: [...additions, ...library.bookmarks].slice(0, 200),
          dismissedSuggested: library.dismissedSuggested.filter((url) => !additions.some((item) => item.url === url)),
        }),
      };
    });
  };

  const pickFile = async () => {
    setError(null);
    if (nativeBrowser?.pickImportFile) {
      try {
        const picked = await nativeBrowser.pickImportFile(fileKind);
        if (!picked) return;
        setFileName(picked.name);
        if (fileKind === "cookies") setRawCookies(picked.content);
        else setRawBookmarks(picked.content);
      } catch (err) {
        setError(formatUserError(err, t));
      }
      return;
    }
    fileInputRef.current?.click();
  };

  const runLocalBrowserImport = async () => {
    if (!nativeBrowser?.importFromLocalBrowser || !selectedBrowser || !selectedSourceProfile) return;
    if (!importCookiesFlag && !importBookmarksFlag) {
      setError(t("browser.importSelectAtLeastOne"));
      return;
    }
    const importCookies = importCookiesFlag && selectedSourceProfile.hasCookies;
    let domains = scopeMode === "current" && currentHost ? [currentHost] : undefined;
    if (importCookies && scopeMode === "custom") {
      domains = parseImportDomains(customDomains);
      if (!domains) {
        setError(null);
        setInvalidDomains(true);
        domainInput.current?.focus();
        domainInput.current?.scrollIntoView({ block: "center" });
        return;
      }
    }
    setError(null);
    setKeychainDenied(false);
    setBusy(true);
    try {
      const res = await nativeBrowser.importFromLocalBrowser({
        browserId: selectedBrowser.id,
        sourceProfileId: selectedSourceProfile.id,
        targetProfileId,
        importCookies,
        importBookmarks: importBookmarksFlag && selectedSourceProfile.hasBookmarks,
        ...(domains?.length ? { domains } : {}),
      });
      if (res.bookmarks.length > 0) {
        mergeBookmarks(res.bookmarks);
      }
      if (res.error) {
        setKeychainDenied(Boolean(res.keychainDenied));
        setError(res.error);
        return;
      }
      if (res.cookiesImported === 0 && res.bookmarks.length === 0) {
        setError(
          res.warnings[0] ??
            (scopeMode === "current" && currentHost
              ? t("browser.importNoCookiesForDomain", { domain: currentHost })
              : t("browser.importNothing")),
        );
        return;
      }
      if (res.cookiesImported > 0) {
        onCookiesImported?.();
      }
      if (res.cookiesImported > 0 && res.bookmarks.length > 0) {
        api.overlays.toast(
          t("browser.importBrowserDoneBoth", {
            cookies: res.cookiesImported,
            bookmarks: res.bookmarks.length,
            browser: selectedBrowser.name,
          }),
          { kind: "ok" },
        );
      } else if (res.cookiesImported > 0) {
        api.overlays.toast(
          t("browser.importCookiesDone", { imported: res.cookiesImported, skipped: res.cookiesSkipped }),
          { kind: "ok" },
        );
      } else {
        api.overlays.toast(t("browser.importBookmarksDone", { n: res.bookmarks.length }), { kind: "ok" });
      }
      close();
    } catch (err) {
      setError(formatUserError(err, t));
    } finally {
      setBusy(false);
    }
  };

  const runFileImport = async () => {
    setError(null);
    if (fileKind === "cookies") {
      if (!nativeBrowser) {
        setError(t("browser.desktopOnly"));
        return;
      }
      if (!cookiePreview.count) {
        setError(t("browser.importNothing"));
        return;
      }
      const targetUrl = headerTargetUrl.trim() || currentUrl || undefined;
      if (cookiePreview.format === "header" && !targetUrl) {
        setError(t("browser.importHeaderUrlRequired"));
        return;
      }
      setBusy(true);
      try {
        const res = await nativeBrowser.importCookies(targetProfileId, rawCookies, targetUrl);
        if (res.imported === 0 && res.errors.length > 0) {
          setError(res.errors[0] ?? t("browser.importNothing"));
          return;
        }
        if (res.imported > 0) onCookiesImported?.();
        api.overlays.toast(t("browser.importCookiesDone", { imported: res.imported, skipped: res.skipped }), {
          kind: "ok",
        });
        close();
      } catch (err) {
        setError(formatUserError(err, t));
      } finally {
        setBusy(false);
      }
      return;
    }

    if (!bookmarkPreview.length) {
      setError(t("browser.importNothing"));
      return;
    }
    mergeBookmarks(bookmarkPreview);
    api.overlays.toast(t("browser.importBookmarksDone", { n: bookmarkPreview.length }), { kind: "ok" });
    close();
  };

  const formatLabel =
    cookiePreview.format === "json"
      ? "JSON"
      : cookiePreview.format === "netscape"
        ? "Netscape"
        : cookiePreview.format === "curl"
          ? "cURL"
          : cookiePreview.format === "header"
            ? t("browser.cookieHeader")
            : null;

  const canRunBrowserImport =
    !busy &&
    !detecting &&
    Boolean(selectedBrowser && selectedSourceProfile) &&
    ((importCookiesFlag && Boolean(selectedSourceProfile?.hasCookies)) ||
      (importBookmarksFlag && Boolean(selectedSourceProfile?.hasBookmarks)));

  const canRunFileImport =
    !busy && (fileKind === "cookies" ? cookiePreview.count > 0 && Boolean(nativeBrowser) : bookmarkPreview.length > 0);

  return (
    <div className="wbb-import-dlg">
      {canDetectLocal ? (
        <div className="dtabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={sourceMode === "browser"}
            onClick={() => {
              setSourceMode("browser");
              setError(null);
              setKeychainDenied(false);
            }}
          >
            {t("browser.importTabLocal")}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={sourceMode === "file"}
            onClick={() => {
              setSourceMode("file");
              setError(null);
              setKeychainDenied(false);
            }}
          >
            {t("browser.importTabFile")}
          </button>
        </div>
      ) : (
        <div className="dtabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={fileKind === "cookies"}
            onClick={() => {
              setFileKind("cookies");
              setError(null);
              setFileName(null);
            }}
          >
            {t("browser.importTabCookies")}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={fileKind === "bookmarks"}
            onClick={() => {
              setFileKind("bookmarks");
              setError(null);
              setFileName(null);
            }}
          >
            {t("browser.importTabBookmarks")}
          </button>
        </div>
      )}

      <input
        ref={fileInputRef}
        type="file"
        hidden
        accept={fileKind === "cookies" ? ".json,.txt" : ".html,.htm"}
        onChange={(e) => {
          const file = e.currentTarget.files?.[0];
          if (!file) return;
          setFileName(file.name);
          void file.text().then((content) => {
            if (fileKind === "cookies") setRawCookies(content);
            else setRawBookmarks(content);
          });
          e.currentTarget.value = "";
        }}
      />

      {sourceMode === "browser" && canDetectLocal ? (
        <div className="wbb-import-pane">
          {detecting ? (
            <div className="wbb-import-loading">
              <SurfacePending variant="lines" labelKey="browser.importDetecting" />
            </div>
          ) : detectedBrowsers.length === 0 ? (
            <div className="wbb-import-empty-card">
              <span className="wiz-opt-ic" aria-hidden="true">
                <Icon name="globe" cls="sm" />
              </span>
              <div className="grow">
                <b>{t("browser.importNoBrowsers")}</b>
                <p>{t("browser.importNoBrowsersSub")}</p>
              </div>
              <button type="button" className="btn sm" onClick={() => setSourceMode("file")}>
                {t("browser.importTabFile")}
              </button>
            </div>
          ) : (
            <>
              <div className="wbb-import-sec-label">{t("browser.importChooseBrowser")}</div>
              <WizardOptionGroup mode="radio" layout="grid" label={t("browser.importChooseBrowser")}>
                {detectedBrowsers.map((b) => {
                  const brand = BROWSER_BRAND_META[b.id] ?? { glyph: b.name[0] ?? "B", tone: "#475569" };
                  const profSummary =
                    b.profiles.length === 1
                      ? (b.profiles[0]?.name ?? "Default")
                      : t("browser.importProfileCount", { n: b.profiles.length });
                  return (
                    <WizardOptionCard
                      key={b.id}
                      compact
                      selected={selectedBrowser?.id === b.id}
                      onSelect={() => {
                        setSelectedBrowserId(b.id);
                        const nextProf = b.profiles[0];
                        setSelectedSourceProfileId(nextProf?.id ?? "");
                        setImportCookiesFlag(loginOnly || (nextProf?.hasCookies ?? true));
                        setImportBookmarksFlag(!loginOnly && Boolean(nextProf?.hasBookmarks));
                        setError(null);
                        setKeychainDenied(false);
                      }}
                      leading={
                        <span className="wbb-browser-mark" style={{ "--b-tone": brand.tone } as React.CSSProperties}>
                          {brand.glyph}
                        </span>
                      }
                      title={b.name}
                      description={profSummary}
                    />
                  );
                })}
              </WizardOptionGroup>

              {selectedBrowser && selectedBrowser.profiles.length > 1 ? (
                <div className="wbb-import-group">
                  <div className="wbb-import-sec-label">{t("browser.importSourceProfile")}</div>
                  <div className="wbb-pill-row" role="toolbar" aria-label={t("browser.importSourceProfile")}>
                    {selectedBrowser.profiles.map((prof) => {
                      const active = selectedSourceProfile?.id === prof.id;
                      return (
                        <button
                          key={prof.id}
                          type="button"
                          aria-pressed={active}
                          className={`wbb-choice-pill${active ? " is-active" : ""}`}
                          onClick={() => {
                            setSelectedSourceProfileId(prof.id);
                            setError(null);
                          }}
                        >
                          <Icon name="user" cls="xs" />
                          <span className="ell">{prof.name}</span>
                          {prof.email ? <small className="ell">{prof.email}</small> : null}
                        </button>
                      );
                    })}
                  </div>
                </div>
              ) : null}

              {selectedSourceProfile ? (
                <div className="wbb-import-group">
                  <div className="wbb-import-sec-label">{t("browser.importWhat")}</div>
                  <WizardToggleList>
                    <WizardToggleRow
                      icon="key"
                      title={t("browser.importItemCookies")}
                      description={t("browser.importItemCookiesSub")}
                      checked={importCookiesFlag && selectedSourceProfile.hasCookies}
                      disabled={!selectedSourceProfile.hasCookies}
                      onChange={setImportCookiesFlag}
                    />
                    <WizardToggleRow
                      icon="globe"
                      title={t("browser.importItemBookmarks")}
                      description={t("browser.importItemBookmarksSub")}
                      badge={
                        typeof selectedSourceProfile.bookmarkCount === "number" &&
                        selectedSourceProfile.bookmarkCount > 0
                          ? String(selectedSourceProfile.bookmarkCount)
                          : undefined
                      }
                      checked={importBookmarksFlag && selectedSourceProfile.hasBookmarks}
                      disabled={!selectedSourceProfile.hasBookmarks}
                      onChange={setImportBookmarksFlag}
                    />
                  </WizardToggleList>
                </div>
              ) : null}

              {importCookiesFlag && selectedSourceProfile?.hasCookies ? (
                <div className="wbb-import-group">
                  <div className="wbb-import-sec-label">{t("browser.importScope")}</div>
                  <div className="wbb-pill-row" role="toolbar" aria-label={t("browser.importScope")}>
                    {currentHost ? (
                      <button
                        type="button"
                        aria-pressed={scopeMode === "current"}
                        className={`wbb-choice-pill${scopeMode === "current" ? " is-active" : ""}`}
                        onClick={() => setScopeMode("current")}
                      >
                        <span>{t("browser.importScopeCurrent", { domain: currentHost })}</span>
                      </button>
                    ) : null}
                    <button
                      type="button"
                      aria-pressed={scopeMode === "all"}
                      className={`wbb-choice-pill${scopeMode === "all" ? " is-active" : ""}`}
                      onClick={() => setScopeMode("all")}
                    >
                      <span>{t("browser.importScopeAll")}</span>
                    </button>
                    <button
                      type="button"
                      aria-pressed={scopeMode === "custom"}
                      className={`wbb-choice-pill${scopeMode === "custom" ? " is-active" : ""}`}
                      onClick={() => setScopeMode("custom")}
                    >
                      <span>{t("browser.importScopeDomains")}</span>
                    </button>
                  </div>
                  {scopeMode === "custom" ? (
                    <input
                      ref={domainInput}
                      type="text"
                      className="input mono wbb-domain-input"
                      value={customDomains}
                      aria-invalid={invalidDomains}
                      aria-describedby={invalidDomains ? domainErrorId : undefined}
                      placeholder={t("browser.importDomainsPlaceholder")}
                      aria-label={t("browser.importScopeDomains")}
                      onChange={(e) => {
                        setCustomDomains(e.currentTarget.value);
                        setInvalidDomains(false);
                        setError(null);
                      }}
                    />
                  ) : null}
                  {scopeMode === "custom" && invalidDomains ? (
                    <p className="inline-err" id={domainErrorId} role="alert">
                      {t("browser.importDomainsRequired")}
                    </p>
                  ) : null}
                </div>
              ) : null}

              {selectedBrowser?.requiresKeychain && importCookiesFlag && selectedSourceProfile?.hasCookies ? (
                <div className="notice wbb-keychain-note">
                  <Icon name="lock" cls="sm" />
                  <span>{t("browser.importKeychainNote", { browser: selectedBrowser.name })}</span>
                </div>
              ) : null}
            </>
          )}
        </div>
      ) : (
        <div className="wbb-import-pane">
          {canDetectLocal ? (
            <div className="wbb-pill-row" role="toolbar" aria-label={t("browser.importTabFile")}>
              <button
                type="button"
                aria-pressed={fileKind === "cookies"}
                className={`wbb-choice-pill${fileKind === "cookies" ? " is-active" : ""}`}
                onClick={() => {
                  setFileKind("cookies");
                  setError(null);
                  setFileName(null);
                }}
              >
                <Icon name="key" cls="xs" />
                <span>{t("browser.importTabCookies")}</span>
              </button>
              <button
                type="button"
                aria-pressed={fileKind === "bookmarks"}
                className={`wbb-choice-pill${fileKind === "bookmarks" ? " is-active" : ""}`}
                onClick={() => {
                  setFileKind("bookmarks");
                  setError(null);
                  setFileName(null);
                }}
              >
                <Icon name="globe" cls="xs" />
                <span>{t("browser.importTabBookmarks")}</span>
              </button>
            </div>
          ) : null}

          {fileKind === "cookies" ? (
            <>
              <section
                aria-label={t("browser.importDropTitle")}
                className={`wbb-import-drop${dragOver ? " is-drag" : ""}`}
                onDragOver={(e) => {
                  e.preventDefault();
                  setDragOver(true);
                }}
                onDragLeave={() => setDragOver(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setDragOver(false);
                  const file = e.dataTransfer.files?.[0];
                  if (!file) return;
                  setFileName(file.name);
                  void file.text().then((content) => setRawCookies(content));
                }}
              >
                <span className="wiz-opt-ic" aria-hidden="true">
                  <Icon name="importData" cls="sm" />
                </span>
                <div className="wbb-import-drop-copy">
                  <b>{fileName || t("browser.importDropTitle")}</b>
                  <small>{t("browser.importDropCookiesSub")}</small>
                </div>
                <button type="button" className="btn sm" onClick={() => void pickFile()}>
                  <Icon name="file" cls="xs" />
                  {t("browser.importPickFile")}
                </button>
              </section>
              {!nativeBrowser ? (
                <div className="notice">
                  <Icon name="info" cls="sm" />
                  <span>{t("browser.desktopOnly")}</span>
                </div>
              ) : null}
              <textarea
                className="input mono wbb-import-area"
                rows={5}
                value={rawCookies}
                placeholder={t("browser.importCookiesPlaceholder")}
                onChange={(e) => {
                  setRawCookies(e.currentTarget.value);
                  setError(null);
                }}
              />
              {cookiePreview.format === "header" || (cookiePreview.format === "curl" && !cookiePreview.detectedUrl) ? (
                <div className="field">
                  <label htmlFor="wbb-cookie-url">{t("browser.importHeaderUrlLabel")}</label>
                  <input
                    id="wbb-cookie-url"
                    type="url"
                    className="input mono"
                    value={headerTargetUrl}
                    placeholder="https://example.com"
                    onChange={(e) => {
                      setHeaderTargetUrl(e.currentTarget.value);
                      setError(null);
                    }}
                  />
                </div>
              ) : null}
              <div className="wbb-import-meta">
                <p className="help">{t("browser.importCookiesHint")}</p>
                {cookiePreview.count > 0 ? (
                  <span className="wiz-badge">
                    {formatLabel ? `${formatLabel} · ` : ""}
                    {t("browser.importPreview", { n: cookiePreview.count })}
                  </span>
                ) : null}
              </div>
            </>
          ) : (
            <>
              <section
                aria-label={t("browser.importBookmarksHint")}
                className={`wbb-import-drop${dragOver ? " is-drag" : ""}`}
                onDragOver={(e) => {
                  e.preventDefault();
                  setDragOver(true);
                }}
                onDragLeave={() => setDragOver(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setDragOver(false);
                  const file = e.dataTransfer.files?.[0];
                  if (!file) return;
                  setFileName(file.name);
                  void file.text().then((content) => setRawBookmarks(content));
                }}
              >
                <span className="wiz-opt-ic" aria-hidden="true">
                  <Icon name="importData" cls="sm" />
                </span>
                <div className="wbb-import-drop-copy">
                  <b>{fileName || t("browser.importBookmarksHint")}</b>
                  <small>{t("browser.importDropBookmarksSub")}</small>
                </div>
                <button type="button" className="btn sm" onClick={() => void pickFile()}>
                  <Icon name="file" cls="xs" />
                  {t("browser.importPickFile")}
                </button>
              </section>
              {bookmarkPreview.length > 0 ? (
                <div className="wbb-import-meta">
                  <span className="wiz-badge">{t("browser.importPreview", { n: bookmarkPreview.length })}</span>
                </div>
              ) : null}
            </>
          )}
        </div>
      )}

      {/* Target Ramulus Browser Profile bar */}
      <div className="wbb-import-dest">
        <span className="wbb-import-dest-label">
          <Icon name="user" cls="xs" />
          <span>{t("browser.importTargetProfileLabel")}</span>
        </span>
        {profiles.length > 1 ? (
          <div className="wbb-pill-row">
            {profiles.map((prof) => {
              const label = prof.id === "default" ? t("browser.profileDefault") : prof.name;
              const active = prof.id === targetProfileId;
              return (
                <button
                  key={prof.id}
                  type="button"
                  className={`wbb-choice-pill sm${active ? " is-active" : ""}`}
                  onClick={() => setTargetProfileId(prof.id)}
                >
                  {label}
                </button>
              );
            })}
          </div>
        ) : (
          <span className="pill">{targetProfileName}</span>
        )}
      </div>

      {error ? (
        <div ref={importError} className="inline-err wbb-import-err" role="alert">
          <Icon name="info" cls="xs" />
          <span className="grow">{error}</span>
          {keychainDenied ? (
            <button type="button" className="link-btn" onClick={() => setSourceMode("file")}>
              {t("browser.importTabFile")}
            </button>
          ) : null}
        </div>
      ) : null}

      <div className="wbb-dlg-actions">
        <button type="button" className="btn ghost" onClick={close}>
          {t("common.cancel")}
        </button>
        {sourceMode === "browser" && canDetectLocal ? (
          <button
            type="button"
            className="btn primary"
            disabled={!canRunBrowserImport}
            onClick={() => void runLocalBrowserImport()}
          >
            {busy ? <Icon name="reload" cls="xs wbb-spin" /> : <Icon name="importData" cls="xs" />}
            <span>
              {busy
                ? t("browser.importWorking")
                : selectedBrowser
                  ? t("browser.importFromBrowserCta", { browser: selectedBrowser.name })
                  : t("browser.importRun")}
            </span>
          </button>
        ) : (
          <button
            type="button"
            className="btn primary"
            disabled={!canRunFileImport}
            onClick={() => void runFileImport()}
          >
            {busy ? <Icon name="reload" cls="xs wbb-spin" /> : null}
            <span>{busy ? t("browser.importWorking") : t("browser.importRun")}</span>
          </button>
        )}
      </div>
    </div>
  );
}

export function openCreateProfileDialog(api: ShellApi, onCreated: (profileId: string) => void) {
  const t = api.t;
  api.overlays.dialog((close) => <CreateProfileBody api={api} onCreated={onCreated} close={close} />, {
    title: t("browser.profileNewTitle"),
    sub: t("browser.profileNewSub"),
  });
}

function CreateProfileBody({
  api,
  onCreated,
  close,
}: {
  api: ShellApi;
  onCreated(profileId: string): void;
  close(): void;
}) {
  const t = useT();
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);

  const [creating, setCreating] = useState(false);
  const submit = async () => {
    if (creating) return;
    const trimmed = name.trim();
    if (!trimmed) {
      setError(t("browser.profileNameRequired"));
      return;
    }
    const existing = api.ui.getState().browserData.profiles;
    if (existing.some((p) => p.name.toLowerCase() === trimmed.toLowerCase())) {
      setError(t("browser.profileNameDuplicate"));
      return;
    }
    const id = profileIdFromName(
      trimmed,
      existing.map((p) => p.id),
    );
    setCreating(true);
    try {
      await api.host.client.browser?.createProfile?.({ id, name: trimmed });
      api.host.resources.invalidate("browser:profiles:", { hard: true });
    } catch (err) {
      setError(formatUserError(err, t));
      setCreating(false);
      return;
    }
    api.ui.getState().set((s) => ({
      browserData: {
        ...s.browserData,
        profiles: [...s.browserData.profiles.filter((p) => p.id !== id), { id, name: trimmed }],
      },
    }));
    api.overlays.toast(t("browser.profileCreated", { name: trimmed }), { kind: "ok" });
    onCreated(id);
    close();
  };

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <div className="field">
        <label htmlFor="wbb-prof-name">{t("browser.profileName")}</label>
        <input
          id="wbb-prof-name"
          className="input"
          maxLength={28}
          value={name}
          placeholder={t("browser.profilePlaceholder")}
          aria-invalid={!!error || undefined}
          onChange={(e) => {
            setName(e.currentTarget.value);
            setError(null);
          }}
        />
        {error ? (
          <p className="err" role="alert">
            {error}
          </p>
        ) : null}
      </div>
      <div className="wbb-dlg-actions">
        <button type="button" className="btn ghost" onClick={close}>
          {t("common.cancel")}
        </button>
        <button type="submit" disabled={creating} className="btn primary">
          {t("common.confirm")}
        </button>
      </div>
    </form>
  );
}

export function openBrowserSettingsDialog(
  api: ShellApi,
  currentTabProfileId: string,
  onSelectProfile: (profileId: string) => void,
  onClearProfile: (profileId: string) => void,
) {
  const t = api.t;
  api.overlays.dialog(
    (close) => (
      <BrowserSettingsBody
        api={api}
        currentTabProfileId={currentTabProfileId}
        onSelectProfile={(id) => {
          close();
          onSelectProfile(id);
        }}
        onClearProfile={onClearProfile}
      />
    ),
    {
      title: t("browser.settingsTitle"),
      cls: "wbb-dlg-wide",
    },
  );
}

function BrowserSettingsBody({
  api,
  currentTabProfileId,
  onSelectProfile,
  onClearProfile,
}: {
  api: ShellApi;
  currentTabProfileId: string;
  onSelectProfile(profileId: string): void;
  onClearProfile(profileId: string): void;
}) {
  const t = useT();
  const data = useUi((s) => s.browserData);

  const updateSettings = (patch: Partial<typeof data.settings>) => {
    api.ui.getState().set((s) => ({
      browserData: { ...s.browserData, settings: { ...s.browserData.settings, ...patch } },
    }));
  };

  return (
    <div className="wbb-settings-dlg">
      <div className="field">
        <span className="field-label">{t("browser.settingsSearch")}</span>
        <fieldset className="seg" aria-label={t("browser.settingsSearch")}>
          {(Object.keys(SEARCH_ENGINES) as BrowserSearchEngine[]).map((id) => (
            <button
              key={id}
              type="button"
              aria-pressed={data.settings.searchEngine === id}
              onClick={() => updateSettings({ searchEngine: id })}
            >
              {SEARCH_ENGINES[id].label}
            </button>
          ))}
        </fieldset>
      </div>

      <div className="wbb-setting-row">
        <div>
          <b>{t("browser.settingsDiscover")}</b>
          <p className="help">{t("browser.settingsDiscoverHelp")}</p>
        </div>
        <button
          type="button"
          className="switch"
          role="switch"
          aria-checked={data.settings.discoverLocalServers}
          aria-label={t("browser.settingsDiscover")}
          onClick={() => updateSettings({ discoverLocalServers: !data.settings.discoverLocalServers })}
        />
      </div>

      <div className="wbb-setting-row">
        <div>
          <b>{t("set.browser.autoCopyOnGrab")}</b>
          <p className="help">{t("set.browser.autoCopyOnGrabSub")}</p>
        </div>
        <button
          type="button"
          className="switch"
          role="switch"
          aria-checked={data.settings.autoCopyOnGrab}
          aria-label={t("set.browser.autoCopyOnGrab")}
          onClick={() => updateSettings({ autoCopyOnGrab: !data.settings.autoCopyOnGrab })}
        />
      </div>

      <div className="wbb-settings-profiles">
        <div className="wbb-settings-profiles-head">
          <b>{t("browser.settingsProfiles")}</b>
          <button type="button" className="btn sm" onClick={() => openCreateProfileDialog(api, onSelectProfile)}>
            <Icon name="plus" cls="xs" />
            {t("browser.profileNew")}
          </button>
        </div>
        <div className="wbb-profile-list">
          {data.profiles.map((prof) => {
            const label = prof.id === "default" ? t("browser.profileDefault") : prof.name;
            const active = prof.id === currentTabProfileId;
            return (
              <div key={prof.id} className="wbb-profile-item">
                <Icon name="user" cls="sm" />
                <span className="grow ell">{label}</span>
                {active ? (
                  <span className="tag ok">
                    <Icon name="check" cls="xs" />
                  </span>
                ) : (
                  <button type="button" className="btn xs" onClick={() => onSelectProfile(prof.id)}>
                    {t("common.confirm")}
                  </button>
                )}
                <button type="button" className="btn xs ghost" onClick={() => onClearProfile(prof.id)}>
                  {t("browser.profileClear")}
                </button>
                {prof.id !== "default" ? (
                  <button
                    type="button"
                    className="ibtn sm"
                    aria-label={t("browser.profileDelete")}
                    disabled={active}
                    onClick={async () => {
                      if (
                        !(await api.overlays.confirm({
                          title: t("browser.profileDelete"),
                          body: t("browser.confirmDeleteProfile", { name: label }),
                          ok: t("common.delete"),
                          danger: true,
                        }))
                      )
                        return;
                      try {
                        await api.host.client.browser?.deleteProfile?.(prof.id);
                        api.host.resources.invalidate("browser:profiles:", { hard: true });
                        await api.platform.browser?.deleteProfile?.(prof.id);
                        api.ui.getState().set((s) => {
                          const libraries = { ...s.browserData.libraries };
                          delete libraries[prof.id];
                          return {
                            browsers: Object.fromEntries(
                              Object.entries(s.browsers).filter(([, tab]) => tab.profileId !== prof.id),
                            ),
                            browserData: {
                              ...s.browserData,
                              libraries,
                              profiles: s.browserData.profiles.filter((row) => row.id !== prof.id),
                              activeProfileId:
                                s.browserData.activeProfileId === prof.id ? "default" : s.browserData.activeProfileId,
                            },
                          };
                        });
                        api.overlays.toast(t("browser.profileDeleted", { name: label }));
                      } catch (err) {
                        api.overlays.toast(formatUserError(err, t), { kind: "err" });
                      }
                    }}
                  >
                    <Icon name="trash" cls="xs" />
                  </button>
                ) : null}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
