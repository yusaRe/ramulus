// Visual remote Host directory browser backed by `client.listDirectories` (`GET /api/host/fs/list`).
// Used on Phone, Tablet, Web/H5, and remote Host targets whenever native `platform.pickFolder` is absent.
import { SurfacePending } from "./SurfacePending.tsx";
import "../workbench/creation-dialogs.css";
import type { HostClient } from "@ramulus/client";
import type { HostDirectoryListing } from "@ramulus/core";
import { useCallback, useEffect, useRef, useState } from "react";
import { formatUserError } from "../errors.ts";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";

export interface RemoteDirBrowserProps {
  client: HostClient;
  value: string;
  onChange: (path: string) => void;
  /** Optional callback when the user explicitly confirms the current directory. */
  onSelect?: (path: string) => void;
  /** Placeholder when switched to manual path input mode. */
  placeholder?: string;
}

export function RemoteDirBrowser({
  client,
  value,
  onChange,
  onSelect,
  placeholder = "/path/to/folder",
}: RemoteDirBrowserProps) {
  const t = useT();
  const canBrowse = typeof client.listDirectories === "function";
  const [manualMode, setManualMode] = useState(!canBrowse);
  const [showHidden, setShowHidden] = useState(false);
  const [listing, setListing] = useState<HostDirectoryListing | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const tRef = useRef(t);
  tRef.current = t;
  const valueRef = useRef(value);
  valueRef.current = value;

  const loadDir = useCallback(
    async (targetPath?: string, hidden = showHidden) => {
      if (!client.listDirectories) return;
      abortRef.current?.abort();
      const ac = new AbortController();
      abortRef.current = ac;
      setLoading(true);
      setError(null);
      try {
        const res = await client.listDirectories(targetPath, { showHidden: hidden, signal: ac.signal });
        if (ac.signal.aborted) return;
        setListing(res);
        if (res.path) onChangeRef.current(res.path);
      } catch (err) {
        if (ac.signal.aborted) return;
        setError(formatUserError(err, tRef.current));
      } finally {
        if (!ac.signal.aborted) setLoading(false);
      }
    },
    [client, showHidden],
  );

  useEffect(() => {
    if (!canBrowse || manualMode) return;
    void loadDir(valueRef.current.trim() || undefined, showHidden);
    return () => {
      abortRef.current?.abort();
    };
  }, [canBrowse, loadDir, manualMode, showHidden]);

  if (!canBrowse || manualMode) {
    return (
      <div className="rdir-manual">
        <div className="rdir-bar">
          <input
            className="input mono"
            type="text"
            value={value}
            onChange={(e) => onChange(e.target.value)}
            placeholder={placeholder}
            aria-label={t("dir.manualPath")}
            autoComplete="off"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
          />
          {canBrowse && (
            <button type="button" className="btn ghost sm" onClick={() => setManualMode(false)}>
              <Icon name="folder" />
              <span>{t("dir.browseFolders")}</span>
            </button>
          )}
        </div>
      </div>
    );
  }

  const currentPath = listing?.path ?? value;

  return (
    <section className="rdir" aria-label={t("dir.browseTitle")}>
      <div className="rdir-head">
        <div className="rdir-nav">
          {listing?.parent && (
            <button
              type="button"
              className="ibtn sm"
              onClick={() => void loadDir(listing.parent ?? undefined)}
              aria-label={t("dir.parent")}
              title={t("dir.parent")}
              disabled={loading}
            >
              <Icon name="back" />
            </button>
          )}
          {listing?.home && listing.path !== listing.home && (
            <button
              type="button"
              className="btn ghost sm"
              onClick={() => void loadDir(listing.home ?? undefined)}
              disabled={loading}
            >
              {t("dir.home")}
            </button>
          )}
        </div>
        <div className="rdir-tools">
          <button
            type="button"
            className={`btn ghost sm ${showHidden ? "on" : ""}`.trim()}
            onClick={() => setShowHidden((v) => !v)}
            aria-pressed={showHidden}
          >
            {t("dir.showHidden")}
          </button>
          <button type="button" className="btn ghost sm" onClick={() => setManualMode(true)}>
            {t("dir.manualPath")}
          </button>
        </div>
      </div>

      <div className="rdir-path mono" title={currentPath || "~"}>
        {currentPath || "~"}
      </div>

      {error ? (
        <div className="rdir-err" role="alert">
          <span>{error}</span>
          <button type="button" className="btn ghost sm" onClick={() => void loadDir(value.trim() || undefined)}>
            {t("common.retry")}
          </button>
        </div>
      ) : loading && !listing ? (
        <SurfacePending variant="sidebar" labelKey="dir.loading" />
      ) : listing && listing.entries.length === 0 ? (
        <div className="rdir-empty">{t("dir.empty")}</div>
      ) : (
        <div className="rdir-list" role="listbox" aria-label={t("dir.browseTitle")}>
          {(listing?.entries ?? []).map((entry) => (
            <button
              key={entry.path}
              type="button"
              role="option"
              aria-selected={value === entry.path}
              className={`rdir-row ${value === entry.path ? "on" : ""}`.trim()}
              onClick={() => void loadDir(entry.path)}
            >
              <Icon name="folder" />
              <span className="rdir-name">{entry.name}</span>
              {entry.isGitRepo && <span className="rdir-git">{t("dir.gitRepo")}</span>}
              <Icon name="chev" cls="rdir-chv" />
            </button>
          ))}
        </div>
      )}

      {listing?.truncated && <div className="rdir-note">{t("dir.truncated")}</div>}

      {onSelect && currentPath && (
        <div className="rdir-foot">
          <button type="button" className="btn primary sm" onClick={() => onSelect(currentPath)}>
            {t("dir.useCurrent")}
          </button>
        </div>
      )}
    </section>
  );
}
