// Deferred Companion destination UI surfaces: loaded on demand when entering the Companion destination so
// Workbench cold boot never parses CompanionAvatar (17-species SVGs + 45 KB CSS), use-companion.ts (85 KB),
// or @ramulus/companion (315 KB 10-language species/colorway/pat-line catalog).

import { binaryFilePreview, type CompanionRef } from "@ramulus/core";
import { useMemo, useState } from "react";
import { CompanionActivityLabel } from "../companion/CompanionActivityLabel.tsx";
import { CompanionAvatar } from "../companion/CompanionAvatar.tsx";
import { useCompanionPhase } from "../companion/companion-ref.ts";
import { resolveCompanionDisplayStatus } from "../companion/display-status.ts";
import {
  companionIdOfTabKey,
  companionTurnTarget,
  isBorrowedWorkbenchTabKey,
  openCompanionViewTab,
} from "../companion/keys.ts";
import {
  resolveCompanionFromList,
  toCompanionRef,
  useCompanionActions,
  useCompanionSlice,
  useCompanionSummary,
  useCompanionsDirectory,
  useCompanionTurns,
} from "../companion/use-companion.ts";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { companionCopyItems } from "../model/entity-copy.ts";
import { keyType, type ShellApi } from "../shell/api.ts";
import { useFormTier, useShell } from "../shell/context.ts";
import { useUi } from "../state/ui-store.ts";
import { EmptyState } from "../ui/EmptyState.tsx";
import { deferredSurface, SurfacePending } from "../ui/lazy-chunk.tsx";
import type { MenuItem } from "../ui/overlays.tsx";
import { writeClipboardText } from "../workbench/actions.tsx";
import { WorkbenchTabRender } from "../workbench/index.tsx";
import { wsAndRest } from "../workbench/keys.ts";
import { FileView } from "../workbench/lazy-surfaces.ts";
import { useCompanionTabInfo } from "./companion.tsx";

const CompanionList = deferredSurface(
  () => import("../companion/CompanionList.tsx").then((m) => ({ default: m.CompanionList })),
  <SurfacePending variant="sidebar" />,
);
export const CompanionPanel = deferredSurface(
  () => import("../companion/CompanionPanel.tsx").then((m) => ({ default: m.CompanionPanel })),
  <SurfacePending variant="sidebar" />,
);
const CompanionEmptySanctuary = deferredSurface(() =>
  import("../companion/CompanionCreateWizard.tsx").then((m) => ({ default: m.CompanionEmptySanctuary })),
);
const CompanionSidebarEmpty = deferredSurface(() =>
  import("../companion/CompanionCreateWizard.tsx").then((m) => ({ default: m.CompanionSidebarEmpty })),
);
const CompanionMattersView = deferredSurface(() =>
  import("../companion/CompanionMattersView.tsx").then((m) => ({ default: m.CompanionMattersView })),
);
const CompanionSettingsView = deferredSurface(() =>
  import("../companion/CompanionSettingsView.tsx").then((m) => ({ default: m.CompanionSettingsView })),
);
const CompanionTalkView = deferredSurface(() =>
  import("../companion/CompanionTalkView.tsx").then((m) => ({ default: m.CompanionTalkView })),
);
const CompanionTriggersView = deferredSurface(() =>
  import("../companion/CompanionTriggersView.tsx").then((m) => ({ default: m.CompanionTriggersView })),
);
const CompanionTurnDetailView = deferredSurface(() =>
  import("../companion/CompanionTurnDetailView.tsx").then((m) => ({ default: m.CompanionTurnDetailView })),
);
const CompanionWorkspaceMemoryView = deferredSurface(() =>
  import("../companion/CompanionWorkspaceMemoryView.tsx").then((m) => ({ default: m.CompanionWorkspaceMemoryView })),
);
const CompanionCapabilitiesView = deferredSurface(() =>
  import("../companion/CompanionCapabilitiesView.tsx").then((m) => ({ default: m.CompanionCapabilitiesView })),
);
const LookStudio = deferredSurface(() =>
  import("../companion/LookStudio.tsx").then((m) => ({ default: m.LookStudio })),
);

export async function preloadCompanionSurfaces(): Promise<void> {
  await Promise.all([
    CompanionTalkView.preload(),
    CompanionList.preload(),
    CompanionPanel.preload(),
    CompanionEmptySanctuary.preload(),
  ]);
}

function openCompanionCreateWizardLazy(api: ShellApi, opts?: { onCreated?: () => void }) {
  void import("../companion/CompanionCreateWizard.tsx").then((m) => m.openCompanionCreateWizard(api, opts));
}

function useActiveCompanion(explicitCompanionId?: string | null) {
  const selectedCompanionRef = useUi((s) => s.selectedCompanionRef);
  const { allCompanions, primaryCompanion } = useCompanionsDirectory();
  const explicitCompanion = useMemo(
    () => (explicitCompanionId ? (allCompanions.find((p) => p.companionId === explicitCompanionId) ?? null) : null),
    [allCompanions, explicitCompanionId],
  );
  const targetRef = explicitCompanion ? toCompanionRef(explicitCompanion) : selectedCompanionRef;
  const summaryState = useCompanionSummary(targetRef);
  const resolved = useMemo(
    () =>
      explicitCompanion ??
      summaryState.companion ??
      resolveCompanionFromList(allCompanions, selectedCompanionRef, primaryCompanion?.companionId) ??
      null,
    [allCompanions, explicitCompanion, primaryCompanion?.companionId, selectedCompanionRef, summaryState.companion],
  );
  const companionRef: CompanionRef | null = useMemo(() => {
    if (resolved) return toCompanionRef(resolved);
    return selectedCompanionRef ?? null;
  }, [resolved, selectedCompanionRef]);

  return {
    companion: resolved,
    companionRef,
    hostId: resolved?.hostId ?? null,
    companions: allCompanions,
    summary: summaryState,
  };
}

function CompanionTurnTabView({
  companionId,
  turnId,
  onClose,
}: {
  companionId: string;
  turnId: string;
  onClose: () => void;
}) {
  const t = useT();
  const { turns, refresh } = useCompanionTurns(companionId);
  const turn = useMemo(() => turns.find((item) => item.turnId === turnId) ?? null, [turnId, turns]);

  if (!turn) {
    return (
      <div className="companion-doc-scroll">
        <div className="companion-doc">
          <EmptyState
            surface="stage"
            scene="companion"
            title={t("companion.turn.detail")}
            body={turnId}
            actions={
              <button type="button" className="btn sm" onClick={() => void refresh()}>
                <Icon name="reload" cls="xs" />
                <span>{t("companion.action.refresh")}</span>
              </button>
            }
          />
        </div>
      </div>
    );
  }

  return (
    <div className="companion-doc-scroll is-wide">
      <div className="companion-doc companion-doc-wide">
        <CompanionTurnDetailView companionId={companionId} turn={turn} onClose={onClose} />
      </div>
    </div>
  );
}

export function CompanionTabRender({ tabKey, paneId, hidden }: { tabKey: string; paneId: string; hidden?: boolean }) {
  const api = useShell();
  const type = keyType(tabKey);
  const tabCompanionId = companionIdOfTabKey(tabKey);
  const { companion, companionRef, companions } = useActiveCompanion(tabCompanionId);
  // An inbox visit should not mount a never-opened thread or run its data hooks.
  // Once revealed, keep it alive under the list just like other Stage tabs.
  const phone = useFormTier() === "mobile";
  const [revealed, setRevealed] = useState(!phone || !hidden);
  if (!revealed) {
    if (phone && hidden) return null;
    setRevealed(true);
  }

  if (isBorrowedWorkbenchTabKey(tabKey)) {
    return <WorkbenchTabRender tabKey={tabKey} paneId={paneId} {...(hidden !== undefined ? { hidden } : {})} />;
  }

  if (type === "file") {
    const { ws, rest } = wsAndRest(tabKey);
    const isImg = binaryFilePreview(rest)?.kind === "image";
    return <FileView key={isImg ? `file-img:${ws}` : tabKey} ws={ws} path={rest} paneId={paneId} />;
  }

  if (type === "companion-empty" || companions.length === 0 || !companion) {
    return <CompanionEmptySanctuary />;
  }

  switch (type) {
    case "companion-talk":
      return <CompanionTalkView companionRef={companionRef} />;
    case "companion-matters":
      return <CompanionMattersView companionRef={companionRef} />;
    case "companion-triggers":
      return <CompanionTriggersView companionRef={companionRef} />;
    case "companion-memory":
      return <CompanionWorkspaceMemoryView companionRef={companionRef} />;
    case "companion-market":
    case "companion-capabilities":
      return <CompanionCapabilitiesView companionRef={companionRef} />;
    case "companion-settings":
      return <CompanionSettingsView companionRef={companionRef} />;
    case "companion-studio":
      return (
        <div className="companion-doc-scroll">
          <div className="companion-doc">
            <LookStudio />
          </div>
        </div>
      );
    case "companion-turn": {
      const { companionId: targetCompanionId, turnId } = companionTurnTarget(tabKey);
      return (
        <CompanionTurnTabView
          companionId={targetCompanionId || companion.companionId}
          turnId={turnId}
          onClose={() => api.closeTab(tabKey, paneId)}
        />
      );
    }
    default:
      return <CompanionTalkView companionRef={companionRef} />;
  }
}

export function CompanionSidebar() {
  const { companions } = useActiveCompanion();

  if (companions.length === 0) {
    return <CompanionSidebarEmpty />;
  }
  return <CompanionList />;
}

export function NewCompanionAction() {
  const api = useShell();
  const t = useT();
  return (
    <button
      type="button"
      className="ibtn"
      aria-label={t("companion.create.title")}
      data-tip={t("companion.create.title")}
      onClick={() => openCompanionCreateWizardLazy(api, { onCreated: () => openCompanionViewTab(api, "talk") })}
    >
      <Icon name="plus" cls="sm" />
    </button>
  );
}

export { CompanionActivityLabel };

export function CompanionCrumb({ tabKey }: { tabKey: string | null }) {
  // Talk owns its identity in the pane. Other destinations still need a link back to it.
  if (!tabKey || keyType(tabKey) === "companion-talk" || keyType(tabKey) === "companion-empty") return null;
  return <CompanionDetailCrumb tabKey={tabKey} />;
}

function CompanionDetailCrumb({ tabKey }: { tabKey: string }) {
  const api = useShell();
  const t = useT();
  const info = useCompanionTabInfo(tabKey);
  const { companion } = useActiveCompanion(companionIdOfTabKey(tabKey));
  const companionId = companion?.companionId ?? null;
  const effectivePhase = useCompanionPhase(companionId);
  const quiet = useCompanionSlice(companionId, (s) =>
    companionId ? Boolean(s.companionConfigs?.[companionId]?.quiet) : false,
  );
  const pendingPermissions = useCompanionSlice(companionId, (s) =>
    companionId ? (s.companionPermissions?.[companionId]?.length ?? 0) : 0,
  );
  const isCapabilities = info.title === t("companion.view.capabilities");
  if (!companion) {
    return <span className="cur">{t("companion.space")}</span>;
  }

  const status = resolveCompanionDisplayStatus(companion, { phase: effectivePhase, quiet, pendingPermissions });
  const openCompanionDirectory = () => {
    api.ui.getState().set((state) => ({
      filter: { ...state.filter, "library:sec": "companions" },
    }));
    api.go("library");
  };

  return (
    <>
      {isCapabilities ? (
        <>
          <button type="button" className="crumb-btn" onClick={openCompanionDirectory}>
            {t("rail.library")}
          </button>
          <span className="sep">/</span>
          <button type="button" className="crumb-btn" onClick={openCompanionDirectory}>
            {t("library.section.companions")}
          </button>
          <span className="sep">/</span>
        </>
      ) : null}
      <button
        type="button"
        className="crumb-with-av companion-crumb-companion"
        data-companion-space={companion.companionId}
        onClick={() => openCompanionViewTab(api, "talk", { companionId: companion.companionId })}
        data-tip={t("companion.view.talk")}
      >
        <CompanionAvatar
          companionId={companion.companionId}
          appearance={companion.appearance}
          state={status.pose}
          size={26}
        />
        {isCapabilities ? (
          <span className="crumb-label ell">{companion.name}</span>
        ) : (
          <CompanionActivityLabel name={companion.name} status={status} phase={effectivePhase} />
        )}
      </button>
      <span className="sep">/</span>
      <span className="cur">{info.title}</span>
      {info.badge ? <span className="tag companion-crumb-host">{info.badge}</span> : null}
    </>
  );
}

export function CompanionTopActions({ tabKey }: { tabKey: string | null }) {
  const api = useShell();
  const t = useT();
  const phone = useFormTier() === "mobile";
  const tabCompanionId = tabKey ? companionIdOfTabKey(tabKey) : null;
  const { companion } = useActiveCompanion(tabCompanionId);
  const { pauseCompanion, resumeCompanion } = useCompanionActions();
  if (!companion) return null;

  const type = tabKey ? keyType(tabKey) : "";
  const isStudio = type === "companion-studio";
  const isCapabilities = type === "companion-capabilities";
  const isSettings = type === "companion-settings";
  const isBorrowed = Boolean(tabKey && isBorrowedWorkbenchTabKey(tabKey));

  const moreItems = (): MenuItem[] => [
    ...companionCopyItems(api, companion),
    ...(companion.workspacePath
      ? [
          {
            label: t("file.copyFullPath"),
            preview: companion.workspacePath,
            icon: "copy" as const,
            run: () =>
              void writeClipboardText(companion.workspacePath ?? "").then((ok) => {
                api.overlays.toast(ok ? t("ws.pathCopied") : t("common.copyFailed"), { kind: ok ? "ok" : "err" });
              }),
          },
        ]
      : []),
    { sep: true },
    ...(phone && !isStudio
      ? [
          {
            label: t("companion.studio.title"),
            icon: "palette" as const,
            run: () => openCompanionViewTab(api, "studio", { companionId: companion.companionId }),
          },
        ]
      : []),
    ...(phone && !isSettings
      ? [
          {
            label: t("companion.view.settings"),
            icon: "sliders" as const,
            run: () => openCompanionViewTab(api, "settings", { companionId: companion.companionId }),
          },
        ]
      : []),
    ...(phone && !isCapabilities
      ? [
          {
            label: t("companion.view.capabilities"),
            icon: "link" as const,
            run: () => openCompanionViewTab(api, "capabilities", { companionId: companion.companionId }),
          },
        ]
      : []),
    {
      label: t("companion.view.matters"),
      icon: "goal",
      run: () => openCompanionViewTab(api, "matters", { companionId: companion.companionId }),
    },
    {
      label: t("companion.view.triggers"),
      icon: "bolt",
      run: () => openCompanionViewTab(api, "triggers", { companionId: companion.companionId }),
    },
    {
      label: t("companion.view.workspace"),
      icon: "sparkles",
      run: () => openCompanionViewTab(api, "workspace", { companionId: companion.companionId }),
    },
    { sep: true },
    {
      label: t("companion.panel.workspaces"),
      icon: "branch",
      run: () => {
        api.setRtab("workspaces");
        api.setRight(true);
      },
    },
    {
      label: t("companion.panel.work"),
      icon: "goal",
      run: () => {
        api.setRtab("work");
        api.setRight(true);
      },
    },
    {
      label: t("companion.panel.memoryTriggers"),
      icon: "sparkles",
      run: () => {
        api.setRtab("memory");
        api.setRight(true);
      },
    },
    {
      label: t("companion.panel.files"),
      icon: "folder",
      run: () => {
        api.setRtab("files");
        api.setRight(true);
      },
    },
    ...(companion.status === "paused"
      ? [
          {
            label: t("companion.enableNow"),
            icon: "play" as const,
            run: () => void resumeCompanion(companion.companionId),
          },
        ]
      : companion.status !== "archived"
        ? [
            {
              label: t("companion.cfg.pauseAction"),
              icon: "pause" as const,
              run: () => void pauseCompanion(companion.companionId),
            },
          ]
        : []),
    { sep: true },
    {
      label: t("companion.create.title"),
      icon: "plus",
      run: () => openCompanionCreateWizardLazy(api, { onCreated: () => openCompanionViewTab(api, "talk") }),
    },
  ];

  return (
    <div className="companion-top-acts">
      {isBorrowed && tabKey ? (
        <button
          type="button"
          className="btn xs ghost companion-top-pill"
          aria-label={t("companion.ws.openInWorkbench")}
          data-tip={t("companion.ws.openInWorkbench")}
          onClick={() => api.openTab(tabKey, { dest: "workbench", beside: true })}
        >
          <Icon name="panels" cls="xs" />
          <span className="companion-top-pill-lbl">{t("companion.ws.openInWorkbench")}</span>
        </button>
      ) : null}
      {!phone ? (
        <>
          <button
            type="button"
            className={`btn xs ghost companion-top-pill${isStudio ? " is-on" : ""}`}
            aria-pressed={isStudio}
            aria-label={t("companion.studio.title")}
            data-tip={t("companion.studio.title")}
            onPointerEnter={() => void LookStudio.preload()}
            onFocus={() => void LookStudio.preload()}
            onClick={() =>
              openCompanionViewTab(api, isStudio ? "talk" : "studio", { companionId: companion.companionId })
            }
          >
            <Icon name="palette" cls="xs" />
            <span className="companion-top-pill-lbl">{t("companion.studio.title")}</span>
          </button>
          <button
            type="button"
            className={`btn xs ghost companion-top-pill${isCapabilities ? " is-on" : ""}`}
            aria-pressed={isCapabilities}
            aria-label={t("companion.view.capabilities")}
            data-tip={t("companion.view.capabilities")}
            onPointerEnter={() => void CompanionCapabilitiesView.preload()}
            onFocus={() => void CompanionCapabilitiesView.preload()}
            onClick={() =>
              openCompanionViewTab(api, isCapabilities ? "talk" : "capabilities", {
                companionId: companion.companionId,
              })
            }
          >
            <Icon name="link" cls="xs" />
            <span className="companion-top-pill-lbl">{t("companion.view.capabilities")}</span>
          </button>
          <button
            type="button"
            className={`btn xs ghost companion-top-pill${isSettings ? " is-on" : ""}`}
            aria-pressed={isSettings}
            aria-label={t("companion.view.settings")}
            data-tip={t("companion.view.settings")}
            onPointerEnter={() => void CompanionSettingsView.preload()}
            onFocus={() => void CompanionSettingsView.preload()}
            onClick={() =>
              openCompanionViewTab(api, isSettings ? "talk" : "settings", { companionId: companion.companionId })
            }
          >
            <Icon name="sliders" cls="xs" />
            <span className="companion-top-pill-lbl">{t("companion.settings")}</span>
          </button>
        </>
      ) : null}
      <button
        type="button"
        className="ibtn sm"
        aria-label={t("common.more")}
        data-tip={t("common.more")}
        aria-haspopup="menu"
        onClick={(e) => api.overlays.menu(e.currentTarget, moreItems(), { align: "end" })}
      >
        <Icon name="more" cls="sm" />
      </button>
    </div>
  );
}
