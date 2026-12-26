// Settings overlay:
// Clean 4-group architecture (Preferences · AI & capabilities · Devices & hosts · Data & system),
// pinned About & updates footer on desktop, 3-level breadcrumbs, grouped tablet switcher,
// concentric mobile hub, and keyboard-navigable instant search.
import "../styles/settings.css";
import "../styles/pages.css";
import { isDndActive, isWithinQuietHours } from "@ramulus/core";
import {
  type ReactNode,
  Suspense,
  useCallback,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useEnsureDeferredSnapshot, useHostTree } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { Icon, Kbd } from "../icons.tsx";
import {
  activeCloudUser,
  cloudUserInitials,
  unlockedCloudSyncLabel,
  useCloudAccountState,
} from "../model/use-cloud-account.ts";
import { type DesktopUpdateStatus, isRemoteOnlyPlatform } from "../platform.ts";
import { useFormTier, useSettingsClosing, useShell } from "../shell/context.ts";
import { useDeviceEnvironment } from "../shell/environment.ts";
import {
  hasMobileUpdateAttention,
  hasWebUpdateAttention,
  useMobileUpdate,
  useWebUpdate,
} from "../shell/UpdateNotice.tsx";
import { useUi } from "../state/ui-store.ts";
import { ErrorBoundary } from "../ui/errors.tsx";
import { KeepAlivePanels } from "../ui/KeepAlivePanels.tsx";
import { SurfacePending } from "../ui/lazy-chunk.tsx";
import { SetSection } from "./controls.tsx";
import { openCloudSignInDialog } from "./host/CloudSignInDialog.tsx";
import {
  isSettingPageId,
  SETTING_GROUPS,
  SETTING_PAGE_BY_ID,
  type SettingPageDef,
  type SettingPageId,
  type SettingSearchHit,
  searchSettings,
  visibleSettingPages,
} from "./registry.ts";
import { preloadSettingsCss, preloadSettingsPage, SettingsPage } from "./SettingsPages.tsx";

type PageId = SettingPageId;

function highlightMatch(text: string, needle: string): ReactNode {
  if (!needle) return text;
  const idx = text.toLowerCase().indexOf(needle);
  if (idx < 0) return text;
  return (
    <>
      {text.slice(0, idx)}
      <mark>{text.slice(idx, idx + needle.length)}</mark>
      {text.slice(idx + needle.length)}
    </>
  );
}

export function Settings() {
  useEnsureDeferredSnapshot(true);
  const api = useShell();
  const closing = useSettingsClosing();
  const t = useT();
  const tier = useFormTier();
  const env = useDeviceEnvironment();
  const isRemoteOnly = isRemoteOnlyPlatform(api.platform);
  const hasSystemPermissions = Boolean(api.platform.systemPermissions);
  const rawPage = useUi((s) => s.settings);
  const settingsTarget = useUi((s) => s.settingsTarget);
  const dndUntil = useUi((s) => s.prefs.notifications.dndUntil);
  const quietHours = useUi((s) => s.prefs.notifications.quietHours);
  const dndActive = isDndActive(dndUntil) || isWithinQuietHours(quietHours);
  const cloudAcct = useCloudAccountState();
  const cloudUser = activeCloudUser(cloudAcct);
  const cloudSyncLocked = cloudAcct.syncState === "locked" || cloudAcct.syncState === "error";
  const parsedPage: PageId = isSettingPageId(rawPage) ? rawPage : "general";
  const page: PageId =
    isRemoteOnly && parsedPage === "peers"
      ? "host"
      : !hasSystemPermissions && parsedPage === "systemPermissions"
        ? "general"
        : parsedPage;
  const cur = SETTING_PAGE_BY_ID[page];
  const displayPage = useDeferredValue(page);
  const executors = useHostTree((s) => s.executors);
  const veil = useRef<HTMLDivElement>(null);
  const rootScrollRef = useRef<HTMLDivElement>(null);
  const mainRef = useRef<HTMLDivElement>(null);
  const [readyPages, setReadyPages] = useState<ReadonlySet<PageId>>(() => new Set());
  const markPageReady = useCallback((p: PageId) => {
    setReadyPages((prev) => (prev.has(p) ? prev : new Set(prev).add(p)));
  }, []);
  const [appVersion, setAppVersion] = useState<string>(
    api.platform.webRelease?.version || import.meta.env?.VITE_RAMULUS_RELEASE_VERSION || "0.1.0",
  );
  const [desktopUpdate, setDesktopUpdate] = useState(false);
  const webUpdate = useWebUpdate();
  const mobileUpdate = useMobileUpdate();
  const updateAttention = desktopUpdate || hasWebUpdateAttention(webUpdate) || hasMobileUpdateAttention(mobileUpdate);

  useEffect(() => {
    void preloadSettingsCss();
  }, []);

  useEffect(() => {
    const updater = api.platform.desktop?.updater;
    if (!updater) return;
    let alive = true;
    let receivedStatus = false;
    const applyStatus = (st: DesktopUpdateStatus) => {
      if (!alive) return;
      const v = (st.currentVersion ?? "").replace(/^v/i, "").trim();
      if (v) setAppVersion(v);
      setDesktopUpdate(st.shouldNotify !== false && (st.state === "available" || st.state === "downloaded"));
    };
    void updater
      .status()
      .then((initial) => {
        if (!receivedStatus) applyStatus(initial);
      })
      .catch(() => {});
    const unsub = updater.onStatus((next) => {
      receivedStatus = true;
      applyStatus(next);
    });
    return () => {
      alive = false;
      unsub();
    };
  }, [api.platform.desktop?.updater]);

  const tabsRef = useRef<HTMLElement>(null);
  const seat: "dock" | "push" = tier === "mobile" || tier === "medium-sheet" ? "push" : "dock";
  const seatRef = useRef(seat);
  seatRef.current = seat;
  const [root, setRoot] = useState(
    () => (tier === "mobile" || tier === "medium-sheet") && page === "general" && !settingsTarget,
  );
  const rootRef = useRef(root);
  rootRef.current = root;
  const prevSeatRef = useRef(seat);
  useEffect(() => {
    if (prevSeatRef.current === seat) return;
    prevSeatRef.current = seat;
    if (seat === "dock") {
      setRoot(false);
      setTitled(false);
    }
  }, [seat]);
  const [titled, setTitled] = useState(false);
  const [q, setQ] = useState("");
  const [selectedHostKey, setSelectedHostKey] = useState("local");
  const [jump, setJump] = useState<{ page: PageId; key: string | undefined } | null>(null);
  const shortcuts = useUi((s) => s.prefs.shortcuts);
  const hideKeys = env.formFactor === "phone" && env.input.keyboardMode === "virtual";
  const isVirtualKb = env.input.keyboardMode === "virtual";
  const isTouch = env.touchClient;
  const visiblePages = useMemo(
    () => visibleSettingPages(hideKeys, { remoteOnly: isRemoteOnly, hasSystemPermissions }),
    [hasSystemPermissions, hideKeys, isRemoteOnly],
  );
  const pageOrder = useMemo(() => visiblePages.map((p) => p.id), [visiblePages]);
  const visibleNav = useMemo(
    () =>
      SETTING_GROUPS.map((g) => ({
        g: g.g,
        items: g.pages
          .filter((id) => {
            const def = SETTING_PAGE_BY_ID[id];
            return (
              !(hideKeys && def.hideOnVirtualKb) &&
              !(isRemoteOnly && def.hideOnRemoteOnly) &&
              (!def.requiresSystemPermissions || hasSystemPermissions)
            );
          })
          .map((id) => SETTING_PAGE_BY_ID[id]),
      })).filter((g) => g.items.length > 0),
    [hasSystemPermissions, hideKeys, isRemoteOnly],
  );

  const pageLabel = useCallback(
    (item: SettingPageDef) => t(isRemoteOnly && item.remoteOnlyLabel ? item.remoteOnlyLabel : item.label),
    [isRemoteOnly, t],
  );
  const pageSub = useCallback(
    (item: SettingPageDef) => t(isRemoteOnly && item.remoteOnlyRootSub ? item.remoteOnlyRootSub : item.rootSub),
    [isRemoteOnly, t],
  );

  const close = useCallback(() => api.ui.getState().set(() => ({ settings: null, settingsTarget: null })), [api.ui]);
  const go = useCallback(
    (id: PageId, key?: string) => {
      api.ui.getState().set(() => ({ settings: id, settingsTarget: null }));
      setRoot(false);
      setTitled(false);
      setQ("");
      setJump({ page: id, key });
    },
    [api.ui],
  );
  useEffect(() => {
    if (!settingsTarget) return;
    setRoot(false);
    setTitled(false);
    setJump({ page, key: settingsTarget });
    api.ui.getState().set(() => ({ settingsTarget: null }));
  }, [api.ui, page, settingsTarget]);
  const flashTimerRef = useRef<{ timer: number; el: HTMLElement } | null>(null);
  useEffect(
    () => () => {
      if (flashTimerRef.current) {
        window.clearTimeout(flashTimerRef.current.timer);
        flashTimerRef.current.el.classList.remove("flash");
        flashTimerRef.current = null;
      }
    },
    [],
  );
  useEffect(() => {
    const stage = mainRef.current;
    if (!readyPages.has(displayPage)) return;
    if (!jump || jump.page !== displayPage) return;
    const panel = stage?.querySelector<HTMLElement>(`[data-keep-alive-panel="${CSS.escape(displayPage)}"]`) ?? stage;
    const target = jump.key ? panel?.querySelector<HTMLElement>(`[data-setting="${CSS.escape(jump.key)}"]`) : null;
    const element = target || panel?.querySelector<HTMLElement>("h1");
    setJump((prev) => (prev === jump ? null : prev));
    if (target) {
      let ancestor: HTMLElement | null = target.parentElement;
      while (ancestor && ancestor !== stage) {
        if (ancestor.tagName === "DETAILS") {
          (ancestor as HTMLDetailsElement).open = true;
        }
        ancestor = ancestor.parentElement;
      }
      if (target.tagName === "DETAILS") {
        (target as HTMLDetailsElement).open = true;
      }
      if (flashTimerRef.current) {
        window.clearTimeout(flashTimerRef.current.timer);
        flashTimerRef.current.el.classList.remove("flash");
      }
      target.scrollIntoView?.({
        block: target.clientHeight > (stage?.clientHeight ?? 0) ? "start" : "center",
        behavior: window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth",
      });
      target.classList.remove("flash");
      void target.offsetWidth;
      target.classList.add("flash");
      const timer = window.setTimeout(() => {
        target.classList.remove("flash");
        if (flashTimerRef.current?.el === target) flashTimerRef.current = null;
      }, 1600);
      flashTimerRef.current = { timer, el: target };
    }
    element?.focus({ preventScroll: true });
  }, [displayPage, jump, readyPages]);
  useLayoutEffect(() => {
    if (seat !== "push" || root) return;
    const activeTab = tabsRef.current?.querySelector<HTMLButtonElement>(`[data-page="${page}"]`);
    activeTab?.scrollIntoView?.({ inline: "nearest", block: "nearest" });
  }, [page, seat, root]);
  useEffect(() => {
    const el = veil.current;
    if (!el) return;
    const ret = document.activeElement as HTMLElement | null;
    const openedDest = api.ui.getState().dest;
    (
      (seatRef.current === "push" && rootRef.current
        ? el.querySelector<HTMLElement>(".set-root-title")
        : el.querySelector<HTMLElement>(".set-main h1")) ??
      el.querySelector<HTMLElement>(".set-nav [aria-current=true]")
    )?.focus?.({ preventScroll: true });
    const returnToList = () => {
      setRoot(true);
      setTitled((rootScrollRef.current?.scrollTop ?? 0) > (veil.current?.closest('[data-tier="mobile"]') ? 18 : 36));
    };
    const onSettingsBack = (e: Event) => {
      if (e.defaultPrevented) return;
      if (seatRef.current === "push" && !rootRef.current) {
        e.preventDefault();
        returnToList();
      }
    };
    const key = (e: KeyboardEvent) => {
      if (api.overlays.hasOverlay() || e.defaultPrevented) return;
      if (e.key === "Escape") {
        e.preventDefault();
        if (seatRef.current === "push" && !rootRef.current) {
          returnToList();
        } else {
          close();
        }
      } else if (!e.altKey && !e.shiftKey && (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "f") {
        e.preventDefault();
        if (seatRef.current === "push") {
          setRoot(true);
          requestAnimationFrame(() => {
            const inp = el.querySelector<HTMLInputElement>(".set-root .set-search input");
            inp?.focus();
            inp?.select();
          });
        } else {
          const inp = el.querySelector<HTMLInputElement>(".set-nav .set-search input");
          inp?.focus();
          inp?.select();
        }
      }
    };
    addEventListener("keydown", key);
    window.addEventListener("ramulus:settings-back", onSettingsBack);
    return () => {
      removeEventListener("keydown", key);
      window.removeEventListener("ramulus:settings-back", onSettingsBack);
      const active = document.activeElement;
      if (
        ret &&
        document.contains(ret) &&
        api.ui.getState().dest === openedDest &&
        (!active || active === document.body || el.contains(active))
      ) {
        ret.focus({ preventScroll: true });
      }
    };
  }, [api.overlays, api.ui, close]);
  const needle = q.trim().toLowerCase();
  const hits: SettingSearchHit[] = useMemo(
    () =>
      needle
        ? searchSettings(q, {
            t,
            isVirtualKb: hideKeys,
            isTouch,
            remoteOnly: isRemoteOnly,
            hasSystemPermissions,
            platform: api.platform.kind,
            executors,
            shortcuts,
          })
        : [],
    [api.platform.kind, executors, hasSystemPermissions, hideKeys, isRemoteOnly, needle, q, shortcuts, t, isTouch],
  );

  // Desktop dock pins "account" at the top as a profile card and "about" in a dedicated footer
  // so identity and all 4 settings groups scan cleanly in one viewport.
  const aboutDef = SETTING_PAGE_BY_ID.about;
  const showHeaderAccount = !needle || hits.some((hit) => hit.page === "account");
  const showFooterAbout = !needle || hits.some((hit) => hit.page === "about");
  const dockGroups = visibleNav
    .map((g) => ({
      ...g,
      items: g.items.filter(
        (item) => item.id !== "about" && item.id !== "account" && (!needle || hits.some((hit) => hit.page === item.id)),
      ),
    }))
    .filter((g) => g.items.length > 0);
  const rootGroups = visibleNav
    .map((g) => ({
      ...g,
      items: g.items.filter((item) => item.id !== "account"),
    }))
    .filter((g) => g.items.length > 0);
  const activeNavGroup = visibleNav.find((g) => g.items.some((item) => item.id === page)) ?? visibleNav[0];
  const matchedGroupCount = visiblePages.reduce(
    (count, p) => (hits.some((hit) => hit.page === p.id) ? count + 1 : count),
    0,
  );
  const resetRootScroll = useCallback(() => {
    const el = rootScrollRef.current;
    if (el && el.scrollTop > 0) el.scrollTop = 0;
    setTitled(false);
  }, []);
  const focusSearchInput = () => {
    const selector = seat === "push" ? ".set-root .set-search input" : ".set-nav .set-search input";
    veil.current?.querySelector<HTMLInputElement>(selector)?.focus();
  };
  const onHitKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>) => {
    const activeStage = seat === "push" ? ".set-root" : ".set-main";
    const list = [...(veil.current?.querySelectorAll<HTMLButtonElement>(`${activeStage} .set-row.hit`) ?? [])];
    const idx = list.indexOf(e.currentTarget);
    if (e.key === "ArrowDown" && idx >= 0) {
      e.preventDefault();
      list[Math.min(list.length - 1, idx + 1)]?.focus();
    } else if (e.key === "ArrowUp" && idx >= 0) {
      e.preventDefault();
      if (idx === 0) focusSearchInput();
      else list[idx - 1]?.focus();
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      setQ("");
      focusSearchInput();
    }
  };
  const searchField = (
    <div className="set-search">
      <Icon name="search" />
      <input
        placeholder={t("set.search")}
        aria-label={t("set.search")}
        value={q}
        onFocus={() => {
          if (seat === "push" && root) resetRootScroll();
        }}
        onChange={(e) => {
          setQ(e.target.value);
          if (seat === "push" && root) resetRootScroll();
        }}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return;
          if (e.key === "Escape" && q) {
            e.preventDefault();
            e.stopPropagation();
            setQ("");
          } else if (e.key === "Enter" && hits[0]) {
            e.preventDefault();
            go(hits[0].page, hits[0].target);
          } else if (e.key === "ArrowDown" && hits.length) {
            const activeStage = seat === "push" ? ".set-root" : ".set-main";
            veil.current?.querySelector<HTMLButtonElement>(`${activeStage} .set-row.hit`)?.focus();
            e.preventDefault();
          }
        }}
      />
      {q ? (
        <button
          type="button"
          className="set-search-clear"
          aria-label={t("set.clearInput")}
          onClick={(e) => {
            setQ("");
            if (seat === "push" && root) resetRootScroll();
            (e.currentTarget.parentElement?.querySelector("input") as HTMLInputElement | null)?.focus();
          }}
        >
          <Icon name="x" cls="xs" />
        </button>
      ) : !isVirtualKb ? (
        <span className="set-search-kbd">
          <Kbd k="⌘F" size="sm" />
        </span>
      ) : null}
    </div>
  );
  const results = (
    <div className="set-root-results">
      <h1 tabIndex={-1}>{t("set.searchResults")}</h1>
      {hits.length ? (
        <>
          <p className="lead">
            {t("set.searchSummary", { q: q.trim(), groups: matchedGroupCount, count: hits.length })}
          </p>
          {visiblePages.map((pDef) => {
            const pageHits = hits.filter((hit) => hit.page === pDef.id);
            return pageHits.length ? (
              <SetSection key={pDef.id} title={`${t(pDef.group)} › ${pageLabel(pDef)}`}>
                {pageHits.map((hit) => (
                  <button
                    key={hit.id}
                    type="button"
                    className="set-row hit"
                    onClick={() => go(hit.page, hit.target)}
                    onKeyDown={onHitKeyDown}
                  >
                    <span className="rt">
                      <b>{highlightMatch(hit.label, needle)}</b>
                      {hit.sub ? <span className="set-sub">{highlightMatch(hit.sub, needle)}</span> : null}
                    </span>
                    <span className="ctl">
                      {hit.chords?.[0] ? <Kbd k={hit.chords[0]} size="sm" /> : null}
                      <Icon name="chev" cls="sm" />
                    </span>
                  </button>
                ))}
              </SetSection>
            ) : null;
          })}
        </>
      ) : (
        <div className="empty">
          <h3>{t("set.noMatch")}</h3>
          <div className="acts">
            <button type="button" className="btn" onClick={() => setQ("")}>
              {t("set.clearSearch")}
            </button>
          </div>
        </div>
      )}
    </div>
  );
  return (
    <div
      className="set-veil"
      ref={veil}
      data-seat={seat}
      data-root={String(seat === "push" && root)}
      data-titled={String(titled)}
      data-state={closing ? "closing" : undefined}
      inert={closing || undefined}
      role="dialog"
      aria-label={t("set.title")}
    >
      <div className="set-hd">
        {seat === "push" ? (
          <div className="set-push-nav" inert={root} aria-hidden={root || undefined}>
            <button
              type="button"
              className="btn ghost sm set-back"
              aria-label={t("set.backToList")}
              onClick={() => {
                const ev = new CustomEvent("ramulus:settings-back", { cancelable: true });
                window.dispatchEvent(ev);
              }}
            >
              <Icon name="left" cls="sm" />
              <span className="set-hd-btn-label">{t("set.title")}</span>
            </button>
            {tier === "mobile" ? (
              <span className="set-push-title ell" aria-hidden="true">
                {pageLabel(cur)}
              </span>
            ) : null}
            {tier !== "mobile" && activeNavGroup ? (
              <>
                <button
                  type="button"
                  className="set-grp-pick"
                  aria-label={t("set.switchGroup")}
                  aria-haspopup="menu"
                  onClick={(event) =>
                    api.overlays.menu(
                      event.currentTarget,
                      visibleNav.map((g) => ({
                        label: t(g.g),
                        sub: g.items.map((item) => pageLabel(item)).join(" · "),
                        icon: g.items[0]?.icon ?? "gear",
                        checked: g.g === activeNavGroup.g,
                        run: () => {
                          const first = g.items[0];
                          if (first) go(first.id);
                        },
                      })),
                      { align: "start" },
                    )
                  }
                >
                  <span>{t(activeNavGroup.g)}</span>
                  <Icon name="down" cls="xs" />
                </button>
                <nav className="set-tabs" ref={tabsRef} aria-label={t("set.categories")}>
                  {activeNavGroup.items.map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      data-page={item.id}
                      aria-current={item.id === page ? "page" : "false"}
                      onPointerEnter={() => preloadSettingsPage(item.id)}
                      onFocus={() => preloadSettingsPage(item.id)}
                      onClick={() => go(item.id)}
                    >
                      {pageLabel(item)}
                    </button>
                  ))}
                </nav>
              </>
            ) : null}
          </div>
        ) : null}
        {seat === "push" && tier === "mobile" && root ? (
          <button
            type="button"
            className="btn ghost sm set-hd-search"
            data-act="set-search"
            aria-label={t("set.search")}
            tabIndex={titled ? 0 : -1}
            aria-hidden={!titled || undefined}
            onClick={() => {
              resetRootScroll();
              focusSearchInput();
            }}
          >
            <Icon name="search" cls="sm" />
          </button>
        ) : null}
        <span className="crumb">
          <span>{t("set.title")}</span>
          {needle ? (
            <>
              <span className="sep">/</span>
              <span className="cur">{t("set.searchResults")}</span>
            </>
          ) : (
            <>
              <span className="sep">/</span>
              <span className="crumb-grp">{t(cur.group)}</span>
              <span className="sep">/</span>
              <span className="cur">{pageLabel(cur)}</span>
            </>
          )}
        </span>
        <span className="set-hd-title" aria-hidden="true">
          {root ? (needle ? t("set.searchResults") : t("set.title")) : pageLabel(cur)}
        </span>
        <button
          type="button"
          className="btn ghost sm"
          data-act="set-close"
          data-kbd={isVirtualKb ? undefined : "Esc"}
          aria-label={t("set.close")}
          onClick={close}
        >
          <Icon name="x" cls="sm" />
          <span className="set-hd-btn-label">{t("common.close")}</span>
        </button>
      </div>
      {seat === "dock" ? (
        <div className="set-nav">
          <div className="set-nav-top sb-top">{searchField}</div>
          {showHeaderAccount ? (
            <div className="set-nav-acct-wrap">
              <div className={`set-nav-acct${page === "account" ? " is-active" : ""}`}>
                <button
                  type="button"
                  className="set-nav-acct-main"
                  aria-current={page === "account" ? "page" : undefined}
                  onPointerEnter={() => preloadSettingsPage("account")}
                  onFocus={() => preloadSettingsPage("account")}
                  onClick={() => go("account")}
                >
                  <span className={`set-nav-acct-av${cloudUser ? " is-signed-in" : ""}`} aria-hidden="true">
                    {cloudUser?.avatarUrl ? (
                      <img src={cloudUser.avatarUrl} alt="" referrerPolicy="no-referrer" />
                    ) : cloudUser ? (
                      cloudUserInitials(cloudUser.displayName)
                    ) : (
                      <Icon name="user" cls="sm" />
                    )}
                  </span>
                  <span className="set-nav-acct-copy">
                    <span className="set-nav-acct-name ell">
                      {cloudUser ? cloudUser.displayName : t("set.account")}
                    </span>
                    <span className="set-nav-acct-sub ell">
                      {cloudUser
                        ? cloudAcct.syncState === "unlocked"
                          ? t(unlockedCloudSyncLabel(cloudAcct))
                          : cloudSyncLocked
                            ? t("cloudSync.lockedBadge")
                            : (cloudUser.email ??
                              t(
                                `cloudAccount.plan${cloudUser.plan[0]?.toUpperCase()}${cloudUser.plan.slice(1)}` as "cloudAccount.planFree",
                              ))
                        : t("set.account.sidebarOptionalSub")}
                    </span>
                  </span>
                  {cloudUser ? (
                    <span className={`set-nav-acct-plan${cloudUser.plan !== "free" ? " is-pro" : ""}`}>
                      {cloudUser.plan.toUpperCase()}
                    </span>
                  ) : null}
                </button>
                {!cloudUser && page !== "account" && (!cloudAcct.hostStatus || cloudAcct.hostStatus.enabled) ? (
                  <button type="button" className="btn sm set-nav-acct-cta" onClick={() => openCloudSignInDialog(api)}>
                    {t("cloudAccount.signInShort")}
                  </button>
                ) : null}
              </div>
            </div>
          ) : null}
          <nav className="set-nav-b sbb" aria-label={t("set.categories")}>
            {dockGroups.length || showFooterAbout || showHeaderAccount ? (
              dockGroups.map((g) => (
                <fieldset className="set-grp" key={g.g} aria-labelledby={g.g}>
                  <div className="sh" id={g.g}>
                    <span className="t">{t(g.g)}</span>
                  </div>
                  {g.items.map((item) => {
                    const isNotifyDnd = item.id === "notifications" && dndActive;
                    const isSyncAttention = item.id === "data" && cloudSyncLocked;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        className="row"
                        aria-current={item.id === page}
                        onPointerEnter={() => preloadSettingsPage(item.id)}
                        onFocus={() => preloadSettingsPage(item.id)}
                        onClick={() => go(item.id)}
                      >
                        <span className="idtw">
                          <Icon name={isNotifyDnd ? "bellOff" : item.icon} />
                        </span>
                        <span className="lbl">
                          <span className="t">{pageLabel(item)}</span>
                        </span>
                        {isNotifyDnd ? (
                          <span className="set-nav-badge" title={t("set.notify.dndActiveBadge")}>
                            {t("set.notify.dndActiveBadge")}
                          </span>
                        ) : isSyncAttention ? (
                          <span className="set-nav-badge" title={t("cloudSync.lockedBadge")}>
                            {t("cloudSync.lockedBadge")}
                          </span>
                        ) : null}
                      </button>
                    );
                  })}
                </fieldset>
              ))
            ) : (
              <div className="empty-note">{t("set.noMatch")}</div>
            )}
          </nav>
          {showFooterAbout ? (
            <div className="set-nav-foot">
              <button
                type="button"
                className="row set-nav-about"
                aria-current={page === "about"}
                onPointerEnter={() => preloadSettingsPage("about")}
                onFocus={() => preloadSettingsPage("about")}
                onClick={() => go("about")}
              >
                <span className="idtw">
                  <Icon name={aboutDef.icon} />
                </span>
                <span className="lbl">
                  <span className="t">{pageLabel(aboutDef)}</span>
                </span>
                {api.platform.webRelease ? (
                  updateAttention && <i className="set-nav-dot" role="img" aria-label={t("updater.ready")} />
                ) : (
                  <span className={`set-nav-ver num${updateAttention ? " has-update" : ""}`}>
                    {updateAttention ? <i className="set-nav-dot" aria-hidden="true" /> : null}v
                    {mobileUpdate?.currentVersion || appVersion}
                  </span>
                )}
              </button>
            </div>
          ) : null}
        </div>
      ) : null}
      <div className="set-stage">
        {seat === "push" ? (
          <div
            ref={rootScrollRef}
            className="set-root"
            inert={!root}
            onScroll={(e) => {
              if (seat === "push" && root) {
                setTitled(e.currentTarget.scrollTop > (tier === "mobile" ? 18 : 36));
              }
            }}
          >
            <div className="set-root-in">
              <h1 className="set-root-title" tabIndex={-1}>
                {t("set.title")}
              </h1>
              <div className="set-root-search">{searchField}</div>
              {needle ? (
                results
              ) : (
                <nav className="set-root-nav" aria-label={t("set.categories")}>
                  <section className="set-root-acct-card">
                    <button
                      type="button"
                      className="set-root-row set-root-acct-btn"
                      onPointerEnter={() => preloadSettingsPage("account")}
                      onFocus={() => preloadSettingsPage("account")}
                      onClick={() => go("account")}
                    >
                      <span className={`set-nav-acct-av is-lg${cloudUser ? " is-signed-in" : ""}`} aria-hidden="true">
                        {cloudUser?.avatarUrl ? (
                          <img src={cloudUser.avatarUrl} alt="" referrerPolicy="no-referrer" />
                        ) : cloudUser ? (
                          cloudUserInitials(cloudUser.displayName)
                        ) : (
                          <Icon name="user" cls="sm" />
                        )}
                      </span>
                      <span className="set-root-copy">
                        <b>
                          {cloudUser ? cloudUser.displayName : t("set.account")}
                          {cloudUser ? (
                            <span className={`set-nav-acct-plan${cloudUser.plan !== "free" ? " is-pro" : ""}`}>
                              {cloudUser.plan.toUpperCase()}
                            </span>
                          ) : null}
                        </b>
                        <small>
                          {cloudUser ? (cloudUser.email ?? t("set.rootSub.account")) : t("set.rootSub.account")}
                        </small>
                      </span>
                      <Icon name="chev" cls="sm" />
                    </button>
                    {!cloudUser && (!cloudAcct.hostStatus || cloudAcct.hostStatus.enabled) ? (
                      <div className="set-root-acct-acts">
                        <button type="button" className="btn sm primary" onClick={() => openCloudSignInDialog(api)}>
                          <Icon name="user" cls="xs" />
                          <span>{t("cloudAccount.signInCta")}</span>
                        </button>
                      </div>
                    ) : null}
                  </section>
                  {rootGroups.map((g) => (
                    <section className="set-root-grp" key={g.g}>
                      <h2>{t(g.g)}</h2>
                      <div className="set-root-list">
                        {g.items.map((item) => {
                          const isNotifyDnd = item.id === "notifications" && dndActive;
                          const isSyncAttention = item.id === "data" && cloudSyncLocked;
                          return (
                            <button
                              key={item.id}
                              type="button"
                              className="set-root-row"
                              onPointerEnter={() => preloadSettingsPage(item.id)}
                              onFocus={() => preloadSettingsPage(item.id)}
                              onClick={() => go(item.id)}
                            >
                              <span className="set-root-ic" data-group={g.g}>
                                <Icon name={isNotifyDnd ? "bellOff" : item.icon} />
                              </span>
                              <span className="set-root-copy">
                                <b>
                                  {pageLabel(item)}
                                  {isNotifyDnd ? (
                                    <span className="set-nav-badge">{t("set.notify.dndActiveBadge")}</span>
                                  ) : isSyncAttention ? (
                                    <span className="set-nav-badge">{t("cloudSync.lockedBadge")}</span>
                                  ) : item.id === "about" ? (
                                    <span className={`set-nav-ver num${updateAttention ? " has-update" : ""}`}>
                                      {updateAttention ? <i className="set-nav-dot" aria-hidden="true" /> : null}v
                                      {mobileUpdate?.currentVersion || appVersion}
                                    </span>
                                  ) : null}
                                </b>
                                <small>{pageSub(item)}</small>
                              </span>
                              <Icon name="chev" cls="sm" />
                            </button>
                          );
                        })}
                      </div>
                    </section>
                  ))}
                </nav>
              )}
            </div>
          </div>
        ) : null}
        <div
          ref={mainRef}
          className="set-main"
          inert={seat === "push" && root}
          onScroll={(e) => {
            if (seat === "push" && !root) setTitled(e.currentTarget.scrollTop > 36);
          }}
        >
          <div className="set-page" data-initial={readyPages.size === 0 || undefined}>
            {needle && seat === "dock" ? (
              results
            ) : seat === "dock" || !root || readyPages.has(displayPage) ? (
              <KeepAlivePanels
                activeKey={displayPage}
                order={pageOrder}
                maxMounted={10}
                motion="vertical"
                scrollContainerRef={mainRef}
                resetScrollOnFirstVisit
                entries={visiblePages.map((p) => ({
                  key: p.id,
                  render: () => (
                    <ErrorBoundary resetKey={p.id} label={t("error.surface")} retry={t("common.retry")}>
                      <Suspense fallback={<SurfacePending variant="list" />}>
                        <SettingsPage
                          onReady={markPageReady}
                          page={p.id}
                          hostKey={selectedHostKey}
                          setHostKey={setSelectedHostKey}
                          onNavigate={go}
                          target={jump?.page === p.id ? jump.key : undefined}
                          onConsumeTarget={() => setJump((prev) => (prev?.page === p.id ? null : prev))}
                        />
                      </Suspense>
                    </ErrorBoundary>
                  ),
                }))}
              />
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
}
