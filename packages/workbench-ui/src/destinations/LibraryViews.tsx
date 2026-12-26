import { useDeviceAccess, useTarget } from "../device-management/access.ts";
import { DevicePanel, openManagement } from "../device-management/DevicePanel.tsx";
import { SurfacePending } from "../ui/SurfacePending.tsx";
import "./library.css";
import { ProjectCopy } from "./library/ConfigurationReview.tsx";
import { CheckSummary, useMcpChecks } from "./library/McpChecks.tsx";
import "./library/scope.css";
import "./library-orchestration.css";
import "../workbench/orchestration-cards.css";
import "../workbench/new-agent-orchestration.css";
import "../styles/pages.css";
import { newCommandId } from "@ramulus/client";
import {
  type CompanionInstanceConfig,
  type CompanionSummary,
  type ComposioStatus,
  type ExecutorId,
  type HostCompanionDefaults,
  isCompanionLibraryEntryEnabled,
  type LibraryEntry,
  type LibraryExecutor,
  type LibraryKind,
  LibraryResource,
  type McpHealthReport,
  type NativeSyncStatus,
  resolveLibraryTarget,
  type SkillUpdateReport,
} from "@ramulus/core";
import { type ChangeEvent, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { CompanionAvatar } from "../companion/CompanionAvatar.tsx";
import { openCompanionViewTab } from "../companion/keys.ts";
import { useCompanionsDirectory } from "../companion/use-companion.ts";
import { useEnsureDeferredSnapshot, useHostStore, useHostTree } from "../host.tsx";
import { useLocale, useT } from "../i18n.tsx";
import { ExecLogo, Icon, type IconName } from "../icons.tsx";
import { useHostResource } from "../model/use-host-resource.ts";
import { saveClientFileDetailed } from "../platform-io.ts";
import { draftKey } from "../shell/api.ts";
import { useFormTier, useShell } from "../shell/context.ts";
import { triggerHaptic } from "../shell/environment.ts";
import { composerOf, useUi } from "../state/ui-store.ts";
import { EmptyState } from "../ui/EmptyState.tsx";
import { KeepAlivePanels } from "../ui/KeepAlivePanels.tsx";
import { deferredSurface } from "../ui/lazy-chunk.tsx";
import { type MenuItem, useOverlays } from "../ui/overlays.tsx";
import { useLongPress } from "../ui/use-long-press.ts";
import { WizardToggleList, WizardToggleRow } from "../ui/Wizard.tsx";
import { currentWs } from "../workbench/actions.tsx";
import { Section, StaticRow } from "./common.tsx";
import { AgentAssignments, AgentFilterButton, FilteredTarget, matchesAgent } from "./library/AgentAssignments.tsx";
import { aggregateNativeInventory } from "./library/aggregate.ts";
import { BulkReview, BulkSelection, SelectGroup } from "./library/BulkSelection.tsx";
import { ByAgentView } from "./library/ByAgentView.tsx";
import { useUnmanagedNativeSummary } from "./library/bring-in.ts";
import { type AssignmentAction, groupedRows, portableLibraryItem, selectRange } from "./library/bulk.ts";
import { CapabilityRoutingPage } from "./library/CapabilityRoutingPage.tsx";
import { ConnectorsPanel } from "./library/ConnectorsPanel.tsx";
import {
  type LibrarySectionCountDetail,
  type LibrarySectionCounts,
  useLibrarySectionCounts,
} from "./library/counts.ts";
import { EffectivePreviewButton } from "./library/EffectivePreview.tsx";
import { HookEditorModal } from "./library/HooksSection.tsx";
import { InstructionConflict, ProjectWriteScope } from "./library/InstructionProtection.tsx";
import { AgentFilesSection, InstructionEditorModal, InstructionSetsBar } from "./library/InstructionsAndFiles.tsx";
import { InYourAgentsSection } from "./library/InYourAgentsSection.tsx";
import { LibraryItemIcon, libraryEntryIconProps } from "./library/LibraryItemIcon.tsx";
import { CategoryDiscovery, MarketView } from "./library/MarketView.tsx";
import { McpConnectModal } from "./library/McpConnectModal.tsx";
import { McpEditorModal, McpHealthBadge, McpInlineToolsDrawer } from "./library/McpSection.tsx";
import { NativeAssets } from "./library/NativeAssets.tsx";
import { NativeSyncModal } from "./library/NativeSyncModal.tsx";
import { PackageInstallModal } from "./library/PackageInstallModal.tsx";
import { PluginsSection } from "./library/PluginsSection.tsx";
import { ProfileGallery } from "./library/ProfileGallery.tsx";
import { ProfileEditorModal, SuiteEditorModal, SuiteTopologyPreview } from "./library/ProfilesAndSuites.tsx";
import { ProjectSyncSection } from "./library/ProjectSyncSection.tsx";
import { ResourceReader } from "./library/ResourceReader.tsx";
import { RevisionHistoryModal } from "./library/RevisionHistoryModal.tsx";
import { SkillFilesModal } from "./library/SkillFilesModal.tsx";
import {
  BuiltinSkillsSection,
  SkillEditorModal,
  SkillUpdatesStrip,
  useBuiltinSkillSearch,
} from "./library/SkillsSection.tsx";
import { SuiteGallery } from "./library/SuiteGallery.tsx";
import {
  buildToggleTargetCommand,
  confirmHookEnable,
  EXECUTOR_NAMES,
  LIBRARY_GROUPS,
  LibraryError,
  LibraryScopeButton,
  LibrarySegmentedTabs,
  LibraryTopChrome,
  type NativeStatusSummary,
  promptPathDialog,
  SECTIONS,
  TargetChipMatrix,
  useLibraryMutation,
  useLibraryScope,
  useLibrarySection,
  useLibrarySettings,
  useLibraryViewMode,
  useRawLibrarySectionId,
  useTargetExecutors,
} from "./library/shared.tsx";
import { GroupTargets, useLibraryEntries, useLibraryOwner, useTargetCatalog } from "./library/TargetSelection.tsx";
import { rawLibraryId, targetEligibility } from "./library/target-catalog.ts";
import { hookEventLabel } from "./library-hooks.tsx";
import { useActiveStrip } from "./use-active-strip.ts";

const AuthorWithAgent = deferredSurface(() => import("./library/AuthorWithAgent.tsx"));

function formatSectionCountTip(
  detail: LibrarySectionCountDetail | null | undefined,
  t: ReturnType<typeof useT>,
): string | undefined {
  if (!detail || (detail.discovered === 0 && detail.builtin === 0)) return undefined;
  const parts: string[] = [];
  if (detail.managed > 0) parts.push(t("library.count.managed", { count: detail.managed }));
  if (detail.discovered > 0) parts.push(t("library.count.inAgents", { count: detail.discovered }));
  if (detail.builtin > 0) parts.push(t("library.count.builtin", { count: detail.builtin }));
  return parts.length > 0 ? parts.join(" · ") : undefined;
}

export function LibraryBody() {
  useEnsureDeferredSnapshot(true);
  const api = useShell();
  const t = useT();
  const { allCompanions } = useCompanionsDirectory();
  const current = useLibrarySection();
  const counts = useLibrarySectionCounts();
  return (
    <>
      {LIBRARY_GROUPS.map((group) => {
        const items = SECTIONS.filter((section) => section.group === group.id);
        return (
          <Section key={group.id} title={t(group.label)}>
            {items.map((section) => {
              const detail = counts[section.id];
              const count = section.id === "companions" ? allCompanions.length : detail ? detail.total : null;
              const tip = section.id === "companions" ? undefined : formatSectionCountTip(detail, t);
              return (
                <StaticRow
                  key={section.id}
                  icon={section.icon}
                  title={t(section.titleKey)}
                  {...(count !== null ? { meta: String(count), metaMuted: count === 0 } : {})}
                  {...(tip ? { tip } : {})}
                  current={current.id === section.id}
                  onOpen={() => {
                    api.go("library");
                    api.ui.getState().set((state) => ({ filter: { ...state.filter, "library:sec": section.id } }));
                  }}
                />
              );
            })}
          </Section>
        );
      })}
    </>
  );
}

function summary(resource: LibraryEntry["resource"], t: ReturnType<typeof useT>): string {
  switch (resource.kind) {
    case "instruction":
      return resource.linkedFile
        ? `${resource.linkedFile} · ${resource.text.split("\n").find((l) => l.trim()) ?? ""}`
        : (resource.text.split("\n").find((line) => line.trim()) ?? "");
    case "skill":
      return resource.description;
    case "hook":
      return [
        hookEventLabel(t, resource.event),
        resource.matcher,
        t("library.hook.seconds", { seconds: resource.timeout }),
      ]
        .filter(Boolean)
        .join(" · ");
    case "mcp":
      return resource.server.transport === "stdio"
        ? `${resource.server.command} ${resource.server.args.join(" ")}`.trim()
        : resource.server.url;
    case "profile":
      return [
        resource.access === "read-only" ? t("library.profile.readOnlyTag") : null,
        resource.model ?? null,
        resource.description,
      ]
        .filter(Boolean)
        .join(" · ");
    case "suite":
      return [
        t(`library.suite.mode.${resource.orchestration.mode}` as "library.suite.mode.worktree-fanout"),
        t("library.suite.rolesCount", { count: resource.profiles.length }),
        resource.description,
      ]
        .filter(Boolean)
        .join(" · ");
  }
}

function LibraryMobileToolbar({ counts }: { counts: LibrarySectionCounts }) {
  const api = useShell();
  const t = useT();
  const current = useLibrarySection();
  const scope = useLibraryScope();

  const chooseSection = (id: string) => {
    api.ui.getState().set((state) => ({ filter: { ...state.filter, "library:sec": id } }));
  };
  const openSections = (anchor: HTMLButtonElement) => {
    triggerHaptic(api.platform, api.ui, "selection");
    const items: MenuItem[] = [];
    for (const group of LIBRARY_GROUPS) {
      items.push({ group: t(group.label) });
      for (const section of SECTIONS) {
        if (section.group !== group.id) continue;
        const count = counts[section.id]?.total;
        items.push({
          label: t(section.titleKey),
          icon: section.icon,
          checked: current.id === section.id,
          ...(count === undefined ? {} : { r: String(count) }),
          run: () => chooseSection(section.id),
        });
      }
    }
    api.overlays.menu(anchor, items);
  };
  const strip = useActiveStrip(current.id);
  const hideScope =
    current.id === "market" ||
    current.id === "connectors" ||
    current.id === "companions" ||
    current.id === "suites" ||
    current.id === "plugins";
  const trailing = hideScope ? null : (
    <button
      type="button"
      className="mob-dest-pill lib-mob-scope-pill"
      aria-haspopup="menu"
      aria-label={`${t("library.scope.label")} · ${scope.isGlobal ? t("library.scope.global") : (scope.workspace?.name ?? t("lib.selectWorkspace"))}`}
      onClick={(event) => {
        triggerHaptic(api.platform, api.ui, "selection");
        const items: MenuItem[] = [
          {
            label: t("library.scope.global"),
            icon: "globe",
            checked: scope.isGlobal,
            run: () => scope.setScope("global"),
          },
          { sep: true },
          ...scope.available.map((w) => {
            const projectName = scope.projects.find((p) => p.id === w.projectId)?.name ?? "";
            return {
              label: w.name,
              ...(projectName ? { sub: projectName } : {}),
              icon: (w.role === "home" ? "home" : w.role === "companion" ? "mark" : "work") as IconName,
              checked: !scope.isGlobal && w.id === scope.workspace?.id,
              run: () => scope.setScope(w.id),
            };
          }),
        ];
        api.overlays.menu(event.currentTarget, items);
      }}
    >
      <Icon name={scope.isGlobal ? "globe" : "work"} cls="xs" />
      <span className="lib-mob-scope-label ell">
        {scope.isGlobal ? t("library.instr.source.global") : (scope.workspace?.name ?? t("lib.selectWorkspace"))}
      </span>
      <Icon name="down" cls="xs" />
    </button>
  );

  return (
    <nav className="lib-mob-nav" aria-label={t("lib.allSections")}>
      <button
        type="button"
        className="ibtn lib-sections-trigger"
        aria-label={t("lib.allSections")}
        aria-haspopup="menu"
        onClick={(event) => openSections(event.currentTarget)}
      >
        <Icon name="list" cls="sm" />
      </button>
      <div className="lib-mob-tabs" ref={strip}>
        {SECTIONS.map((section) => (
          <button
            key={section.id}
            type="button"
            className="lib-mob-tab"
            aria-current={section.id === current.id ? "page" : undefined}
            onClick={() => {
              triggerHaptic(api.platform, api.ui, "selection");
              chooseSection(section.id);
            }}
          >
            {t(section.shortTitleKey)}
          </button>
        ))}
      </div>
      {trailing}
    </nav>
  );
}

function LibraryEntryRow({
  entry,
  isSuite,
  suiteOpen,
  mcpOpen,
  scopeWorkspaceId,
  workspaceName,
  targetExecutors,
  focused,
  nativeStatus,
  sharedSkillsDir,
  mcpRouterEnabled,
  selectMode,
  selected,
  onToggleSelect,
  mutation,
  mcpHealth,
  mcpChecking,
  mcpMissing,
  skillHasUpdate,
  composioStatus,
  onOpenConnectors,
  onCheckMcp,
  onToggleMcp,
  onToggleMcpPolicy,
  onAfterMcpToggle,
  onOpenSkillFiles,
  onToggleSuite,
  onEdit,
  onRead,
  onHistory,
  onTestHook,
  onTogglePause,
  onToggleOffHere,
  onBatchRow,
  onReview,
  onRemove,
  onSetTarget,
}: {
  entry: LibraryEntry;
  isSuite: boolean;
  suiteOpen: boolean;
  mcpOpen: boolean;
  scopeWorkspaceId: string | null;
  workspaceName: string | null;
  targetExecutors: readonly ExecutorId[];
  focused?: import("./library/target-catalog.ts").LibraryAgent | undefined;
  nativeStatus?: NativeSyncStatus | null | undefined;
  sharedSkillsDir?: boolean | undefined;
  mcpRouterEnabled?: boolean | undefined;
  selectMode?: boolean | undefined;
  selected?: boolean | undefined;
  onToggleSelect?: ((range: boolean) => void) | undefined;
  mutation: ReturnType<typeof useLibraryMutation>;
  mcpHealth?: McpHealthReport | undefined;
  mcpChecking?: boolean | undefined;
  mcpMissing?: boolean | undefined;
  skillHasUpdate?: boolean | undefined;
  composioStatus?: ComposioStatus | null | undefined;
  onOpenConnectors?: (() => void) | undefined;
  onCheckMcp?: (() => void) | undefined;
  onToggleMcp?: (() => void) | undefined;
  onToggleMcpPolicy?: (() => void) | undefined;
  onAfterMcpToggle?: (() => void) | undefined;
  onOpenSkillFiles?: (() => void) | undefined;
  onToggleSuite: () => void;
  onEdit: () => void;
  onRead?: (() => void) | undefined;
  onHistory: () => void;
  onTestHook?: (() => void) | undefined;
  onTogglePause: () => void;
  onToggleOffHere: () => void;
  onReview: () => void;
  onBatchRow: (enabled: boolean) => void;
  onRemove: () => void;
  onSetTarget: (entry: LibraryEntry, executor: LibraryExecutor, enabled: boolean, inherit?: boolean) => void;
}) {
  const api = useShell();
  const t = useT();
  const rowRef = useRef<HTMLDivElement>(null);
  const isTurnedOff = Boolean(entry.disabled || entry.offHere);
  const isComposioGateway =
    entry.resource.kind === "mcp" &&
    (entry.resource.name.toLowerCase() === "composio" ||
      (entry.resource.server.transport !== "stdio" && entry.resource.server.url.includes("connect.composio.dev")));

  const composioSubtitle = useMemo(() => {
    if (!isComposioGateway) return null;
    const connectedApps = (composioStatus?.toolkits ?? []).filter((tk) => tk.status === "connected");
    const connectedCount = composioStatus?.connectedCount ?? connectedApps.length;
    if (connectedCount <= 0) return t("library.mcp.gatewaySetupApps");
    const prefix = t("library.mcp.gatewayConnectedApps", { count: connectedCount });
    if (connectedApps.length === 0) return prefix;
    const names = connectedApps.slice(0, 4).map((tk) => tk.name);
    const tail = connectedApps.length > 4 ? ` +${connectedApps.length - 4}` : "";
    return `${prefix} · ${names.join(" · ")}${tail}`;
  }, [composioStatus, isComposioGateway, t]);

  const openActionsMenu = (anchor: HTMLElement, point?: { x: number; y: number }) => {
    const items: MenuItem[] = [
      { label: t("common.edit"), icon: "edit", disabled: !!mutation.problem?.unresolved, run: onEdit },
    ];
    if (isComposioGateway && onOpenConnectors) {
      items.push({ label: t("library.mcp.gatewayManageApps"), icon: "link", run: onOpenConnectors });
    }
    if (onOpenSkillFiles) {
      items.push({ label: t("library.skill.files"), icon: "folder", run: onOpenSkillFiles });
    }
    if (entry.resource.kind === "mcp" && onCheckMcp) {
      items.push({ label: t("library.mcp.check"), icon: "reload", disabled: Boolean(mcpChecking), run: onCheckMcp });
    }
    if (entry.resource.kind === "mcp" && mcpRouterEnabled && onToggleMcpPolicy) {
      items.push({
        label:
          entry.resource.server.routerPolicy === "direct"
            ? t("library.mcp.switchShared")
            : t("library.mcp.switchDirect"),
        icon: "server",
        disabled: mutation.locked,
        run: onToggleMcpPolicy,
      });
    }
    if (entry.resource.kind === "hook" && onTestHook) {
      items.push({ label: t("library.hook.test"), icon: "play", run: onTestHook });
    }
    if (isSuite) {
      items.push({
        label: suiteOpen ? t("common.close") : t("agents.store.pill.open"),
        icon: "suites",
        run: onToggleSuite,
      });
    }
    items.push({ sep: true });
    if (entry.resource.kind !== "hook" && !isSuite) {
      items.push(
        {
          label: t("library.assignment.assignAll"),
          icon: "checks",
          disabled: mutation.locked || isTurnedOff,
          run: () => onBatchRow(true),
        },
        {
          label: t("library.assignment.unassignAll"),
          icon: "x",
          disabled: mutation.locked || isTurnedOff,
          run: () => onBatchRow(false),
        },
      );
    }
    items.push({
      label: [entry.disabled ? t("library.resume") : t("library.pause"), t("library.preview.scopeAll")].join(" · "),
      icon: entry.disabled ? "play" : "pause",
      disabled: mutation.locked,
      run: onTogglePause,
    });
    if (!isSuite) {
      items.push({
        label: t("library.wysiwyg.offHereToggle"),
        icon: entry.offHere ? "check" : "pause",
        checked: Boolean(entry.offHere),
        disabled: mutation.locked,
        run: onToggleOffHere,
      });
    }
    items.push(
      { label: t("library.revisions.btn"), icon: "history", run: onHistory },
      { sep: true },
      {
        label: t("library.remove"),
        icon: "trash",
        danger: true,
        disabled: mutation.locked,
        run: onRemove,
      },
    );
    api.overlays.menu(anchor, items, point ? { point } : undefined);
  };

  const lp = useLongPress({
    onLongPress: (ev) => {
      if (!selectMode && rowRef.current) openActionsMenu(rowRef.current, { x: ev.x, y: ev.y });
    },
    haptic: () => triggerHaptic(api.platform, api.ui, "medium"),
  });

  const isExpandable = isSuite || entry.resource.kind === "mcp";
  return (
    <li
      data-library-entry={entry.id}
      className={
        `${isExpandable ? "lib-expandable-item" : ""}${isTurnedOff ? " is-paused" : ""}${selected ? " is-selected" : ""}`.trim() ||
        undefined
      }
    >
      <div
        ref={rowRef}
        className={isExpandable ? "lib-expandable-row" : "lib-flat-row"}
        data-pressing={lp.pressing ? "true" : undefined}
      >
        <div className="lib-row-lead">
          {selectMode ? (
            <input
              type="checkbox"
              className="lib-select-cb"
              aria-label={entry.resource.name}
              checked={Boolean(selected)}
              onChange={(e) => onToggleSelect?.("shiftKey" in e.nativeEvent && e.nativeEvent.shiftKey === true)}
            />
          ) : !isSuite && !focused && scopeWorkspaceId === null ? (
            <button
              type="button"
              role="switch"
              aria-checked={!isTurnedOff}
              aria-label={entry.resource.name}
              title={[
                entry.offHere ? t("library.wysiwyg.offHereToggle") : t("library.preview.scopeAll"),
                t(isTurnedOff ? "library.resume" : "library.pause"),
              ].join(" · ")}
              className={`switch lib-row-switch${!isTurnedOff ? " on" : ""}`}
              disabled={mutation.locked}
              onClick={(e) => {
                e.stopPropagation();
                if (entry.offHere && !entry.disabled) onToggleOffHere();
                else onTogglePause();
              }}
            />
          ) : null}

          <button
            type="button"
            className="library-entry"
            onClick={(e) =>
              selectMode
                ? onToggleSelect?.(e.shiftKey)
                : isSuite
                  ? onToggleSuite()
                  : entry.resource.kind === "skill" && onRead
                    ? onRead()
                    : onEdit()
            }
            onPointerDown={lp.onPointerDown}
            onPointerMove={lp.onPointerMove}
            onPointerUp={lp.onPointerUp}
            onPointerCancel={lp.onPointerCancel}
            onContextMenu={(e) => {
              e.preventDefault();
              if (!selectMode) openActionsMenu(rowRef.current ?? e.currentTarget, { x: e.clientX, y: e.clientY });
            }}
            disabled={!!mutation.problem?.unresolved}
          >
            <LibraryItemIcon {...libraryEntryIconProps(entry)} size={34} />
            <span className="library-entry-copy">
              <strong>
                <span className="ell">{entry.resource.name}</span>
                {isComposioGateway ? (
                  <span className="orch-pill is-accent lib-inline-pill">{t("library.mcp.gatewayBadge")}</span>
                ) : null}
                {entry.resource.kind === "mcp" && mcpRouterEnabled ? (
                  <span className="orch-pill is-muted lib-inline-pill">
                    {entry.resource.server.routerPolicy === "direct"
                      ? t("library.mcp.modeDirect")
                      : t("library.mcp.modeShared")}
                  </span>
                ) : null}
                {entry.offHere ? (
                  <span className="orch-pill is-warn lib-inline-pill">{t("library.wysiwyg.offHere")}</span>
                ) : entry.disabled ? (
                  <span className="orch-pill is-warn lib-inline-pill">{t("library.paused")}</span>
                ) : null}
                {entry.removedUpstream ? (
                  <span className="orch-pill is-warn lib-inline-pill">{t("library.skill.removedUpstream")}</span>
                ) : null}
                {entry.resource.kind === "skill" && skillHasUpdate ? (
                  <span className="orch-pill is-run lib-inline-pill">{t("library.skill.updateAvailable")}</span>
                ) : null}
              </strong>
              <small>
                {composioSubtitle ??
                  (entry.note ? `${entry.note} · ${summary(entry.resource, t)}` : summary(entry.resource, t))}
              </small>
            </span>
          </button>
        </div>

        {selectMode ? (
          <div className="lib-row-actions lib-selection-state">
            {entry.resource.kind === "mcp" ? (
              <McpHealthBadge
                missing={mcpMissing}
                report={mcpHealth}
                checking={mcpChecking}
                expanded={mcpOpen}
                onClick={onToggleMcp}
              />
            ) : null}
            {!isSuite && !isTurnedOff ? (
              <span className="lib-selection-targets">
                {t("library.scope.assigned", {
                  count: targetExecutors.filter((id) => resolveLibraryTarget(entry, scopeWorkspaceId, id).enabled)
                    .length,
                })}
              </span>
            ) : null}
          </div>
        ) : (
          <div className="lib-row-actions">
            {entry.resource.kind === "mcp" ? (
              <McpHealthBadge
                missing={mcpMissing}
                report={mcpHealth}
                checking={mcpChecking}
                expanded={mcpOpen}
                onClick={onToggleMcp}
              />
            ) : null}

            {isComposioGateway && onOpenConnectors ? (
              <button
                type="button"
                className="btn xs lib-soft-btn lib-mcp-gateway-btn"
                onClick={(e) => {
                  e.stopPropagation();
                  onOpenConnectors();
                }}
              >
                <Icon name="link" cls="xs" />
                <span>{t("library.mcp.gatewayManageApps")}</span>
              </button>
            ) : null}

            {isSuite ? (
              <button type="button" className="btn xs ghost" onClick={onEdit} disabled={!!mutation.problem?.unresolved}>
                <Icon name="edit" cls="xs" />
                <span>{t("common.edit")}</span>
              </button>
            ) : focused ? (
              <FilteredTarget
                entry={entry}
                agent={focused}
                workspaceId={scopeWorkspaceId}
                status={nativeStatus}
                mutation={mutation}
                change={onSetTarget}
                review={onReview}
              />
            ) : (
              <TargetChipMatrix
                entry={entry}
                scopeWorkspaceId={scopeWorkspaceId}
                workspaceName={workspaceName}
                targetExecutors={targetExecutors}
                nativeStatus={nativeStatus}
                sharedSkillsDir={sharedSkillsDir}
                mutation={mutation}
                onToggleTarget={onSetTarget}
                onBatchRow={onBatchRow}
                onReview={onReview}
              />
            )}

            <button
              type="button"
              className="ibtn sm lib-row-more"
              aria-label={t("common.more")}
              aria-haspopup="menu"
              disabled={!!mutation.problem?.unresolved}
              onClick={(e) => {
                e.stopPropagation();
                openActionsMenu(e.currentTarget);
              }}
            >
              <Icon name="more" cls="xs" />
            </button>
          </div>
        )}
      </div>
      {suiteOpen && entry.resource.kind === "suite" ? (
        <SuiteTopologyPreview
          orchestration={entry.resource.orchestration}
          profiles={entry.resource.profiles}
          templates={entry.resource.templates}
        />
      ) : null}
      {mcpOpen && entry.resource.kind === "mcp" && onCheckMcp ? (
        <McpInlineToolsDrawer
          entry={entry}
          report={mcpHealth}
          checking={mcpChecking}
          onCheck={onCheckMcp}
          onAfterToggle={onAfterMcpToggle}
        />
      ) : null}
    </li>
  );
}

function RemoveSkillConfirm({
  entry,
  onConfirm,
  close,
}: {
  entry: LibraryEntry;
  onConfirm: (putBack: boolean) => void;
  close: () => void;
}) {
  const t = useT();
  const [putBack, setPutBack] = useState(true);
  return (
    <div className="library-editor">
      <div className="library-editor-body">
        <p className="dlg-confirm-copy">{entry.resource.name}</p>
        {entry.homeOrigin ? (
          <WizardToggleList cls="lib-confirm-toggle-list">
            <WizardToggleRow
              icon="undo"
              title={t("library.skill.putBackLabel", { path: entry.homeOrigin.path })}
              checked={putBack}
              onChange={setPutBack}
            />
          </WizardToggleList>
        ) : null}
      </div>
      <div className="dlg-f">
        <span className="sp" />
        <button type="button" className="btn" onClick={close}>
          {t("common.cancel")}
        </button>
        <button
          type="button"
          className="btn danger"
          onClick={() => {
            close();
            onConfirm(Boolean(entry.homeOrigin && putBack));
          }}
        >
          {t("library.remove")}
        </button>
      </div>
    </div>
  );
}

const ResourcePage = memo(function ResourcePage({
  sectionDetail,
  unmanagedSummary,
  title,
  kind,
  headerSwitch,
  nativeStatus,
  onOpenNativeSync,
  onRefreshNative,
  onOpenMarket,
}: {
  sectionDetail: LibrarySectionCountDetail | null;
  unmanagedSummary: ReturnType<typeof useUnmanagedNativeSummary>;
  title: string;
  kind: LibraryKind;
  headerSwitch?: React.ReactNode;
  nativeStatus: NativeStatusSummary | null;
  onOpenNativeSync: (initialTab?: "sync" | "conflicts" | "inventory", options?: { includeBuiltins?: boolean }) => void;
  onRefreshNative: () => void;
  onOpenMarket: (marketKind: "skills" | "mcp", query?: string) => void;
}) {
  const t = useT();
  const api = useShell();
  const host = useHostStore();
  const overlays = useOverlays();
  const workspaces = useHostTree((state) => state.workspaces);
  const settings = useLibrarySettings();
  const scope = useLibraryScope();
  const [viewMode, setViewMode] = useLibraryViewMode();
  const all = useLibraryEntries(scope.scopeWorkspaceId);
  const { owner, primary } = useLibraryOwner(scope.scopeWorkspaceId);
  const requestedAgent = useUi((state) => state.filter["library:agentFilter"] ?? "");
  const locale = useLocale();
  const [sort, setSort] = useState<"name" | "created" | "updated" | "source" | "manual">(
    kind === "instruction" ? "manual" : "name",
  );
  const [includeOthers, setIncludeOthers] = useState(false);
  const chooseAgent = (id: string) => {
    api.ui.getState().set((state) => ({ filter: { ...state.filter, "library:agentFilter": id } }));
    setIncludeOthers(false);
  };
  const [query, setQuery] = useState("");
  const [searchAll, setSearchAll] = useState(false);
  const clearSearch = useCallback(() => {
    setQuery("");
    setSearchAll(false);
  }, []);

  const [expandedSuite, setExpandedSuite] = useState<string | null>(null);
  const [expandedMcp, setExpandedMcp] = useState<string | null>(null);
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(() => new Set());
  const [selectMode, setMode] = useState(false);
  const pageRef = useRef<HTMLElement>(null);
  const restoreAnchor = useRef<{ id: string; offset: number } | null>(null);
  const setSelectMode = (next: boolean) => {
    const page = pageRef.current;
    const viewport = page?.closest(".pane-body");
    if (page && viewport && viewport.scrollTop > 0) {
      const top = viewport.getBoundingClientRect().top;
      const visible = Array.from(page.querySelectorAll<HTMLElement>("[data-library-entry]")).find(
        (el) => !el.closest("[inert]") && el.getBoundingClientRect().bottom > top + 90,
      );
      if (visible?.dataset.libraryEntry)
        restoreAnchor.current = { id: visible.dataset.libraryEntry, offset: visible.getBoundingClientRect().top };
    }
    setMode(next);
  };
  // biome-ignore lint/correctness/useExhaustiveDependencies: restore the same visible row once after the selection toolbar changes height.
  useLayoutEffect(() => {
    const anchor = restoreAnchor.current;
    restoreAnchor.current = null;
    if (!anchor) return;
    const page = pageRef.current;
    const row = Array.from(page?.querySelectorAll<HTMLElement>("[data-library-entry]") ?? []).find(
      (el) => el.dataset.libraryEntry === anchor.id,
    );
    const viewport = page?.closest(".pane-body");
    if (viewport && row) viewport.scrollTop += row.getBoundingClientRect().top - anchor.offset;
  }, [selectMode]);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [turnedOffExpanded, setTurnedOffExpanded] = useState(false);
  const [turnedOffMatchesOpen, setTurnedOffMatchesOpen] = useState(true);
  const [resolvingConflictId, setResolvingConflictId] = useState<string | null>(null);

  const bundleInputRef = useRef<HTMLInputElement>(null);

  const [onlySelected, setOnlySelected] = useState(false);
  const anchorId = useRef<string | null>(null);
  const resetSelection = (ids: Set<string>) => {
    anchorId.current = null;
    setSelectedIds(ids);
    if (!ids.size) setOnlySelected(false);
  };
  const currentSection = useRawLibrarySectionId();
  const hostName = useHostTree((s) => s.hostSources?.find((x) => x.reference === owner)?.name ?? s.host?.name);
  const generation = useHostTree(
    (s) => s.hostSources?.find((x) => x.reference === owner)?.host?.dataEpoch ?? s.host?.dataEpoch,
  );
  const selectionScope = JSON.stringify([
    generation,
    currentSection,
    owner,
    scope.scopeValue,
    requestedAgent,
    kind,
    searchAll,
    includeOthers,
    settings.activeInstructionSetId,
  ]);
  const previousScope = useRef(selectionScope);
  useEffect(() => {
    if (previousScope.current !== selectionScope) {
      if (selectedIds.size && selectMode) api.overlays.toast(t("library.scope.cleared"), { kind: "info" });
      previousScope.current = selectionScope;
      anchorId.current = null;
      setOnlySelected(false);
      setSelectedIds(new Set());
    }
  }, [selectionScope, api.overlays, selectedIds.size, selectMode, t]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: range selection starts over when the visible ordering changes.
  useEffect(() => {
    anchorId.current = null;
  }, [sort, query, onlySelected, collapsedGroups, turnedOffExpanded, turnedOffMatchesOpen]);

  // MCP live health, router & Composio gateway state
  const composioStatusRes = useHostResource<ComposioStatus>(
    host,
    kind === "mcp" && host.client.libraryComposioStatus ? "library:composioStatus" : null,
    (signal) =>
      host.client.libraryComposioStatus
        ? host.client.libraryComposioStatus({ refresh: false, signal })
        : Promise.reject(new Error("libraryComposioStatus unavailable")),
    { staleTimeMs: 30_000, tags: ["library:composioStatus", "library:native"] },
  );
  const composioStatus = kind === "mcp" ? composioStatusRes.data : null;
  const openConnectors = useCallback(() => {
    api.ui.getState().set((s) => ({ filter: { ...s.filter, "library:sec": "connectors" } }));
  }, [api.ui]);

  // Skills update check state
  const [skillUpdates, setSkillUpdates] = useState<SkillUpdateReport | null>(null);
  const [checkingUpdates, setCheckingUpdates] = useState(false);
  const [cleaningGone, setCleaningGone] = useState(false);

  const connection = useHostTree((state) =>
    scope.workspace ? (host.connectionForWorkspace?.(scope.workspace.id) ?? state.connection) : state.connection,
  );
  const mutation = useLibraryMutation(scope.scopeWorkspaceId);
  const targetCatalog = useTargetCatalog(nativeStatus?.full, scope.scopeWorkspaceId);
  const targetExecutors = useMemo(() => [...targetCatalog.keys()], [targetCatalog]);
  const focused = kind === "suite" ? undefined : targetCatalog.get(requestedAgent);

  const checks = useMcpChecks(all, JSON.stringify([generation, owner, scope.scopeValue]), connection === "live");
  const { reports: mcpHealthMap, checking: checkingMcpIds, refresh: refreshMcpStatus, check: checkMcpServers } = checks;
  const mcpOAuthSeq = useHostTree((state) => state.mcpOAuthSeq ?? 0);
  const mcpRefreshSig = JSON.stringify([
    connection,
    all.filter((e) => e.resource.kind === "mcp").map((e) => [e.id, e.revision]),
    settings.mcpRouter.enabled,
    mcpOAuthSeq,
  ]);
  const lastMcpRefreshRef = useRef<{ sig: string; refresh: typeof refreshMcpStatus } | null>(null);
  useEffect(() => {
    if (kind !== "mcp") {
      lastMcpRefreshRef.current = null;
      return;
    }
    if (lastMcpRefreshRef.current?.sig === mcpRefreshSig && lastMcpRefreshRef.current.refresh === refreshMcpStatus) {
      return;
    }
    lastMcpRefreshRef.current = { sig: mcpRefreshSig, refresh: refreshMcpStatus };
    void refreshMcpStatus(true);
  }, [kind, mcpRefreshSig, refreshMcpStatus]);

  const checkSkillUpdates = async () => {
    if (!host.client.librarySkillsUpdates) return;
    setCheckingUpdates(true);
    try {
      const report = await host.client.librarySkillsUpdates();
      setSkillUpdates(report);
      const count = report.items.filter((i) => i.hasUpdate).length + report.discoveredNew.length;
      if (count === 0) api.overlays.toast(t("library.skill.allUpToDate"), { kind: "ok" });
    } catch (err) {
      api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
    } finally {
      setCheckingUpdates(false);
    }
  };

  const cleanGoneSkills = async () => {
    if (!host.client.librarySkillsRemoveGone || cleaningGone) return;
    setCleaningGone(true);
    try {
      const res = await host.client.librarySkillsRemoveGone();
      api.overlays.toast(t("library.skill.cleanGoneDone", { count: res.removed.length }), { kind: "ok" });
      onRefreshNative();
    } catch (err) {
      api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
    } finally {
      setCleaningGone(false);
    }
  };

  const importLocalPackage = async () => {
    if (host.client.libraryPackagesProbe && host.client.libraryPackagesInstall) {
      overlays.dialog(
        (close) => (
          <PackageInstallModal
            defaultKinds={[kind === "skill" ? "skill" : kind === "suite" ? "suite" : "profile"]}
            onInstalled={onRefreshNative}
            close={close}
          />
        ),
        { title: t("library.pkg.installTitle"), cls: "wide library-editor-dialog" },
      );
      return;
    }
    if (!host.client.libraryPackageImport) return;
    const pickFolder = api.platform.pickFolder;
    const dirPath = await promptPathDialog(overlays, {
      title: t("library.importDirTitle"),
      label: t("library.importDirLabel"),
      placeholder: t("library.importDirPlaceholder"),
      okLabel: t("library.nativeSync.importBtn"),
      cancelLabel: t("common.cancel"),
      pickLabel: t("library.importDirPick"),
      ...(pickFolder ? { onPickFolder: () => pickFolder() } : {}),
    });
    if (!dirPath) return;
    try {
      const res = await host.client.libraryPackageImport(dirPath);
      api.overlays.toast(t("library.importedToast", { kind: res.kind, name: res.name }), { kind: "ok" });
    } catch (err) {
      api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
    }
  };

  const openRevisions = (entry: LibraryEntry) => {
    overlays.dialog(
      (close) => <RevisionHistoryModal entry={entry} scopeWorkspaceId={scope.scopeWorkspaceId} close={close} />,
      {
        title: t("library.revisions.title", { name: entry.resource.name }),
        cls: "wide library-editor-dialog",
      },
    );
  };

  const exportLibraryBundle = async (entries: LibraryEntry[] = all) => {
    const sanitized = entries.map(portableLibraryItem).filter((item) => item !== null);
    const skipped = entries.length - sanitized.length;
    if (skipped)
      api.overlays.toast(`${t("library.bulk.skip", { count: skipped })} · ${t("library.config.unsafe")}`, {
        kind: "info",
      });
    if (!sanitized.length) return;
    const bundle = {
      format: "ramulus-library-bundle",
      version: 1,
      exportedAt: new Date().toISOString(),
      entries: sanitized,
    };
    try {
      const result = await saveClientFileDetailed(
        {
          filename: `ramulus-library-${new Date().toISOString().slice(0, 10)}.json`,
          text: JSON.stringify(bundle, null, 2),
          mimeType: "application/json;charset=utf-8",
        },
        api.platform,
      );
      if (result.saved) api.overlays.toast(t("library.bundle.exportDone", { count: sanitized.length }), { kind: "ok" });
      else if (!result.canceled) api.overlays.toast(t("host.operation.failed"), { kind: "err" });
    } catch (e) {
      api.overlays.toast(e instanceof Error ? e.message : String(e), { kind: "err" });
    }
  };

  const handleImportBundleFile = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    const entriesToImport: Array<{ resource: LibraryEntry["resource"]; note?: string; group?: string }> = [];
    try {
      const parsed = JSON.parse(await file.text()) as {
        format?: string;
        entries?: Array<{ resource?: unknown; note?: unknown; group?: unknown }>;
      };
      if (parsed?.format !== "ramulus-library-bundle" || !Array.isArray(parsed.entries)) {
        throw new Error(t("library.invalidBundle"));
      }
      for (const row of parsed.entries) {
        const res = LibraryResource.safeParse(row?.resource);
        if (!res.success) continue;
        const exists = all.some((ex) => ex.resource.kind === res.data.kind && ex.resource.name === res.data.name);
        if (exists) continue;
        entriesToImport.push({
          resource: res.data,
          ...(typeof row.note === "string" ? { note: row.note } : {}),
          ...(typeof row.group === "string" ? { group: row.group } : {}),
        });
      }
    } catch {
      api.overlays.toast(t("set.backup.importInvalid"), { kind: "err" });
      return;
    }
    if (entriesToImport.length === 0) {
      api.overlays.toast(t("library.bundle.importDone", { count: 0 }), { kind: "info" });
      return;
    }
    const initialFor = (resource: LibraryEntry["resource"]) =>
      focused &&
      resource.kind !== "suite" &&
      resource.kind !== "hook" &&
      !targetEligibility(focused, resource, scope.scopeWorkspaceId, nativeStatus?.full)
        ? [{ executor: focused.id, workspaceId: scope.scopeWorkspaceId }]
        : [];
    const assigned = entriesToImport.filter((item) => initialFor(item.resource).length).length;
    const ok = await overlays.confirm({
      title: `${t("library.bundle.importTitle")} (${entriesToImport.length})`,
      body: [
        t("library.bundle.importHint"),
        assigned && focused
          ? [
              scope.isGlobal ? t("library.scope.global") : scope.workspace?.name,
              focused.name,
              t("library.delivery.coverage", { count: assigned, total: entriesToImport.length }),
            ].join(" · ")
          : t("library.market.unassigned"),
      ].join("\n"),
      ok: t("library.bundle.importConfirm"),
    });
    if (!ok) return;
    let imported = 0;
    for (const item of entriesToImport) {
      const receipt = await host.command(
        "library.add",
        {
          resource: item.resource,
          targets: initialFor(item.resource),
          ...(item.note ? { note: item.note } : {}),
          ...(item.group ? { group: item.group } : {}),
        },
        newCommandId(),
      );
      if (receipt.status === "accepted") imported += 1;
    }
    api.overlays.toast(t("library.bundle.importDone", { count: imported }), { kind: "ok" });
  };

  const openEditor = (entry?: LibraryEntry, hookInitialTab?: "config" | "test") => {
    const activeKind = entry?.resource.kind ?? kind;
    const titleText = entry
      ? activeKind === "hook"
        ? entry.resource.name
        : `${t("common.edit")} · ${entry.resource.name}`
      : t(`library.add.${activeKind}`);
    overlays.dialog(
      (close) => {
        if (activeKind === "instruction") return <InstructionEditorModal entry={entry} close={close} />;
        if (activeKind === "mcp") {
          return (
            <McpEditorModal
              entry={entry}
              healthReport={entry ? mcpHealthMap.get(entry.id) : undefined}
              onHealthUpdated={checks.accept}
              close={close}
            />
          );
        }
        if (activeKind === "skill") return <SkillEditorModal entry={entry} close={close} />;
        if (activeKind === "hook") {
          return (
            <HookEditorModal
              entry={entry}
              workspaceId={scope.workspace?.id}
              initialTab={hookInitialTab}
              close={close}
            />
          );
        }
        if (activeKind === "profile") return <ProfileEditorModal entry={entry} close={close} />;
        return <SuiteEditorModal entry={entry} close={close} />;
      },
      {
        title: titleText,
        cls:
          activeKind === "profile" || activeKind === "suite"
            ? "wiz wide library-editor-dialog"
            : "wide library-editor-dialog",
      },
    );
  };

  const startChatWithSuite = (suiteName: string) => {
    const targetWs = currentWs(api);
    if (!targetWs) {
      api.overlays.toast(t("library.suite.detail.noWorkspaceHint"), { kind: "info" });
      api.actions.addWorkspace();
      return;
    }
    const key = draftKey(targetWs);
    api.ui.getState().set((s) => ({
      comp: {
        ...s.comp,
        [key]: {
          ...composerOf(s, key),
          workspaceId: targetWs,
          suite: suiteName,
          profile: null,
          orchTouched: true,
        },
      },
    }));
    api.openTab(key, { dest: "workbench" });
  };

  const setTarget = async (entry: LibraryEntry, executor: LibraryExecutor, enabled: boolean, inherit?: boolean) => {
    if (inherit && scope.scopeWorkspaceId) return showBatch([entry], { targets: [executor], action: "inherit" });
    const itemKey = `${entry.id}:${executor}`;
    if (
      enabled &&
      targetEligibility(targetCatalog.get(executor), entry.resource, scope.scopeWorkspaceId, nativeStatus?.full)
    )
      return;
    if (entry.resource.kind !== "hook")
      return mutation.assign(entry.id, [{ executor, enabled, inherit }], !!nativeStatus?.full?.supportsAssignment);
    if (mutation.pendingKeys.has(itemKey)) return;
    if (enabled && entry.resource.kind === "hook") {
      const ok = await confirmHookEnable(
        overlays,
        t,
        entry,
        executor,
        scope.isGlobal ? null : (scope.workspace?.name ?? null),
        targetCatalog.get(executor)?.name,
      );
      if (!ok) return;
    }
    await mutation.performItem(
      itemKey,
      buildToggleTargetCommand(entry, scope.scopeWorkspaceId, executor, enabled, inherit),
    );
  };

  const items = useMemo(() => {
    const byKind = all.filter(({ resource }) => resource.kind === kind);
    if (kind === "instruction") {
      return byKind.filter(
        ({ resource }) =>
          resource.kind === "instruction" && (resource.setId ?? "default") === settings.activeInstructionSetId,
      );
    }
    return byKind;
  }, [all, kind, settings.activeInstructionSetId]);

  const revealId = useUi((s) => s.filter["library:revealEntry"]);
  useLayoutEffect(() => {
    if (!revealId || (kind !== "skill" && kind !== "mcp") || currentSection !== (kind === "skill" ? "skills" : "mcp"))
      return;
    const entry = items.find((item) => item.id === revealId || rawLibraryId(item.id) === revealId);
    api.ui.getState().set((state) => {
      const filter = { ...state.filter };
      delete filter["library:revealEntry"];
      return { filter };
    });
    if (!entry) {
      api.overlays.toast(t("library.reader.unavailable"), { kind: "info" });
      return;
    }

    clearSearch();
    setMode(false);
    if (focused && !matchesAgent(entry, focused, scope.scopeWorkspaceId, settings.nativeSync.sharedAgentsSkillsDir))
      setIncludeOthers(true);
    if (entry.disabled || entry.offHere) setTurnedOffExpanded(true);
    const group = entry.group;
    if (group)
      setCollapsedGroups((previous) => {
        const next = new Set(previous);
        next.delete(group);
        return next;
      });

    // Wait for the row to be revealed and the panel's saved scroll position to be restored.
    requestAnimationFrame(() => {
      const row = Array.from(pageRef.current?.querySelectorAll<HTMLElement>("[data-library-entry]") ?? []).find(
        (el) => el.dataset.libraryEntry === entry.id,
      );
      if (!row || row.closest("[inert]")) return;
      const button = row.querySelector<HTMLButtonElement>(".library-entry");
      if (!button) return;
      row.scrollIntoView({ block: "center" });
      button.focus({ preventScroll: true });
      row.dataset.marketReveal = "";
      button.addEventListener("blur", () => delete row.dataset.marketReveal, { once: true });
    });
  }, [
    revealId,
    currentSection,
    kind,
    items,
    api,
    t,
    focused,
    scope.scopeWorkspaceId,
    settings.nativeSync.sharedAgentsSkillsDir,
    clearSearch,
  ]);

  const search = query.trim().toLowerCase();
  const turnedOffOpen = (selectMode && onlySelected) || (search ? turnedOffMatchesOpen : turnedOffExpanded);
  const sourceItems = searchAll ? all : items;
  const sorted = useMemo(
    () =>
      sourceItems.slice().sort((a, b) => {
        if (sort === "updated") return (b.updatedAt ?? b.createdAt) - (a.updatedAt ?? a.createdAt);
        if (sort === "created") return b.createdAt - a.createdAt;
        if (sort === "source") {
          const source = (e: LibraryEntry) =>
            e.origin?.kind === "market"
              ? e.origin.registry
              : e.origin?.kind === "github"
                ? e.origin.repo
                : (e.origin?.kind ?? "manual");
          const order = source(a).localeCompare(source(b), locale);
          if (order) return order;
        }
        if (sort === "manual" && a.resource.kind === "instruction" && b.resource.kind === "instruction")
          return a.resource.order - b.resource.order;
        return a.resource.name.localeCompare(b.resource.name, locale);
      }),
    [sourceItems, sort, locale],
  );
  const matching = useMemo(
    () =>
      sorted.filter(
        ({ resource, note, group }) =>
          !search ||
          [resource.name, resource.kind, note, group, summary(resource, t)].join(" ").toLowerCase().includes(search),
      ),
    [sorted, search, t],
  );
  const gallery = (kind === "suite" || (kind === "profile" && !focused)) && !(searchAll && search);
  const [galleryIds, setGalleryIds] = useState<string[]>([]);
  const reportMatches = useCallback((ids: string[]) => {
    setGalleryIds((previous) =>
      previous.length === ids.length && previous.every((id, i) => id === ids[i]) ? previous : ids,
    );
  }, []);
  const filtered = useMemo(
    () =>
      gallery
        ? items.filter((e) => galleryIds.includes(e.id))
        : !focused
          ? matching
          : matching.filter(
              (e) =>
                e.resource.kind !== "suite" &&
                (includeOthers ||
                  matchesAgent(e, focused, scope.scopeWorkspaceId, settings.nativeSync.sharedAgentsSkillsDir)),
            ),
    [
      gallery,
      items,
      galleryIds,
      focused,
      matching,
      includeOthers,
      scope.scopeWorkspaceId,
      settings.nativeSync.sharedAgentsSkillsDir,
    ],
  );

  // Search narrows the visible rows without discarding a deliberate selection.
  // A different target, workspace, set or collection starts a new selection.
  const validScope = selectionScope === previousScope.current;
  const selected = useMemo(
    () =>
      validScope
        ? gallery
          ? items.filter((e) => selectedIds.has(e.id))
          : groupedRows(
              sorted.filter((e) => selectedIds.has(e.id)),
              kind === "skill",
            ).ordered
        : [],
    [validScope, gallery, items, sorted, selectedIds, kind],
  );
  useEffect(() => {
    if (!validScope || selectedIds.size === selected.length) return;
    setSelectedIds(new Set(selected.map((e) => e.id)));
    if (!selected.length) setOnlySelected(false);
    api.overlays.toast(t("library.bulk.reviewAgain"), { kind: "info" });
  }, [selectedIds.size, selected, validScope, api.overlays, t]);
  const showSelection = selectMode && onlySelected && selected.length > 0;
  const shown = showSelection ? selected : filtered;
  const gallerySelection = selectMode
    ? {
        ids: selectedIds,
        only: showSelection,
        toggle: (id: string, range: boolean) => {
          const order = shown.map((e) => e.id);
          const anchor = range ? anchorId.current : null;
          if (!anchor || !order.includes(anchor)) anchorId.current = id;
          const next = selectRange(selectedIds, order, id, anchor);
          if (!next.size) setOnlySelected(false);
          setSelectedIds(next);
        },
      }
    : undefined;
  const skillUpdateIds = useMemo(
    () => new Set((skillUpdates?.items ?? []).filter((i) => i.hasUpdate).map((i) => i.entryId)),
    [skillUpdates],
  );

  const goneSkillsCount = useMemo(
    () => (kind === "skill" ? items.filter((e) => e.removedUpstream).length : 0),
    [items, kind],
  );

  const model = useMemo(() => groupedRows(shown, kind === "skill"), [shown, kind]);
  const activeShown = model.active;
  const turnedOffShown = model.inactive;
  const skillGroups = model.grouped.length ? model : null;
  const collapsed = (name: string) => !showSelection && collapsedGroups.has(name);
  const assignable = (e: LibraryEntry) =>
    !e.disabled &&
    !e.offHere &&
    e.resource.kind !== "suite" &&
    (e.resource.kind !== "instruction" || (e.resource.setId ?? "default") === settings.activeInstructionSetId);
  const assignableCount = activeShown.filter(assignable).length;
  const collapsedIds = new Set(model.grouped.flatMap(([name, rows]) => (collapsed(name) ? rows.map((e) => e.id) : [])));
  const hiddenCount = activeShown.filter((e) => assignable(e) && collapsedIds.has(e.id)).length;
  const currentHost = owner === primary;
  const management = useDeviceAccess();
  const canGroup =
    (!!nativeStatus?.full?.supportsBatchEdit || !!management.trust?.domains.includes("defaults")) && currentHost;
  const selectionMatches = gallery ? filtered : filtered.filter((e) => !e.disabled && !e.offHere);
  const rangeIds = (entry: LibraryEntry) => {
    if (entry.disabled || entry.offHere) return turnedOffShown.map((e) => e.id);
    const list =
      kind === "skill" && entry.resource.kind === "skill" && entry.group
        ? (model.grouped.find(([name]) => name === entry.group)?.[1] ?? [])
        : model.ungrouped;
    return list.map((e) => e.id);
  };

  const hooksDisabledAgents = useMemo(() => {
    if (kind !== "hook" || !nativeStatus?.full) return [];
    return nativeStatus.full.executors
      .filter((e) => e.installed && e.hooksDisabled)
      .map((e) => EXECUTOR_NAMES[e.executor] ?? e.executor);
  }, [kind, nativeStatus]);

  const primaryHostId = useHostTree((state) => state.host?.id);
  const currentProject =
    scope.scopeWorkspaceId && scope.workspace?.hostId === primaryHostId
      ? nativeStatus?.full?.projects.find(
          (p) => p.workspaceId === rawLibraryId(scope.scopeWorkspaceId ?? "") && p.path === scope.workspace?.path,
        )
      : undefined;
  const inlineConflicts =
    nativeStatus?.full?.problems.filter(
      (p) =>
        !p.nativeAsset &&
        (!scope.scopeWorkspaceId || scope.workspace?.hostId === primaryHostId) &&
        (p.workspaceId ?? null) === (scope.scopeWorkspaceId ? rawLibraryId(scope.scopeWorkspaceId) : null) &&
        p.kind === kind,
    ) ?? [];

  const resolveInlineConflict = async (
    problemId: string,
    action: "take_edits" | "use_ramulus" | "keep_mine" | "retry",
    name: string,
  ) => {
    setResolvingConflictId(problemId);
    try {
      if (action === "take_edits" && host.client.libraryNativeSyncTakeEdits) {
        await host.client.libraryNativeSyncTakeEdits(problemId);
        api.overlays.toast(t("library.nativeSync.takeEditsDone", { name }), { kind: "ok" });
      } else {
        const outcome =
          action === "retry"
            ? await host.client.libraryNativeSyncRun?.()
            : await host.client.libraryNativeSyncResolve?.(problemId, action);
        if (!outcome) return;
        const original = inlineConflicts.find((p) => p.id === problemId);
        const unresolved = outcome.problems.some(
          (problem) =>
            problem.id === problemId ||
            (original?.instructionIssue &&
              problem.workspaceId === original.workspaceId &&
              problem.path === original.path),
        );
        api.overlays.toast(t(unresolved ? "library.protect.unresolved" : "set.saved"), {
          kind: unresolved ? "err" : "ok",
        });
      }
      onRefreshNative();
    } catch (err) {
      api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
    } finally {
      setResolvingConflictId(null);
    }
  };

  const toggleMcpPolicy = async (entry: LibraryEntry) => {
    if (entry.resource.kind !== "mcp") return;
    const nextPolicy: "shared" | "direct" = entry.resource.server.routerPolicy === "direct" ? "shared" : "direct";
    const { routerPolicy: _prev, ...restServer } = entry.resource.server;
    const nextServer = nextPolicy === "direct" ? { ...restServer, routerPolicy: "direct" as const } : restServer;
    const ok = await mutation.performItem(`${entry.id}:policy`, {
      type: "library.update",
      commandId: newCommandId(),
      entryId: entry.id,
      revision: entry.revision,
      resource: { kind: "mcp", name: entry.resource.name, server: nextServer },
      note: entry.note ?? null,
    });
    if (ok) {
      void refreshMcpStatus(false);
      onRefreshNative();
    }
  };

  function impact(entries: LibraryEntry[], showNames = true) {
    const targets = new Map<string, Set<string>>();
    for (const entry of entries)
      for (const target of entry.targets) {
        if (target.mode === "disable") continue;
        const key = target.workspaceId ?? "";
        const names = targets.get(key) ?? new Set<string>();
        names.add(targetCatalog.get(target.executor)?.name ?? EXECUTOR_NAMES[target.executor] ?? target.executor);
        targets.set(key, names);
      }
    return (
      <div className="lib-impact">
        {showNames ? <strong>{entries.map((entry) => entry.resource.name).join(", ")}</strong> : null}
        {[...targets].map(([ws, names]) => (
          <div key={ws}>
            <b>{ws ? (workspaces.find((w) => w.id === ws)?.name ?? ws) : t("library.scope.global")}</b>
            <span>{[...names].join(", ")}</span>
          </div>
        ))}
      </div>
    );
  }
  const pauseResource = async (entry: LibraryEntry) => {
    if (
      (!scope.isGlobal || focused) &&
      !(await overlays.confirm({
        title: t(entry.disabled ? "library.resume" : "library.pause"),
        body: (
          <>
            {t("library.preview.scopeNotice")}
            {impact([entry])}
          </>
        ),
        ok: t(entry.disabled ? "library.resume" : "library.pause"),
      }))
    )
      return;
    if (
      await mutation.performItem(`${entry.id}:pause`, {
        type: "library.setDisabled",
        commandId: newCommandId(),
        entryId: entry.id,
        disabled: !entry.disabled,
      })
    )
      onRefreshNative();
  };
  const handleRemoveEntry = (entry: LibraryEntry) => {
    if (entry.resource.kind === "skill" && entry.homeOrigin) {
      overlays.dialog(
        (close) => (
          <RemoveSkillConfirm
            entry={entry}
            close={close}
            onConfirm={(putBack) => {
              void mutation
                .perform({
                  type: "library.remove",
                  commandId: newCommandId(),
                  entryId: entry.id,
                  revision: entry.revision,
                  ...(putBack ? { putBack: true } : {}),
                })
                .then((ok) => {
                  if (ok) {
                    onRefreshNative();
                  }
                });
            }}
          />
        ),
        { title: t("library.remove"), cls: "confirm library-editor-dialog" },
      );
      return;
    }
    void overlays
      .confirm({
        title: t("library.remove"),
        body: (
          <>
            {t("library.preview.scopeNotice")}
            {impact([entry])}
          </>
        ),
        ok: t("library.remove"),
        danger: true,
      })
      .then((ok) => {
        if (!ok) return;
        void mutation
          .perform({
            type: "library.remove",
            commandId: newCommandId(),
            entryId: entry.id,
            revision: entry.revision,
          })
          .then((done) => {
            if (done) {
              onRefreshNative();
            }
          });
      });
  };

  const showBatch = (entries: LibraryEntry[], intent?: { action: AssignmentAction; targets: string[] }) => {
    const ids = entries.filter(assignable).map((e) => e.id);
    if (!ids.length) return;
    const workspaceName = scope.isGlobal ? null : (scope.workspace?.name ?? null);
    overlays.dialog(
      (close) => (
        <AgentAssignments
          ids={ids}
          initial={nativeStatus?.full}
          focusedId={focused?.id}
          intent={intent}
          hiddenIds={entries
            .filter((e) => collapsedIds.has(e.id) || !filtered.some((row) => row.id === e.id))
            .map((e) => e.id)}
          workspaceId={scope.scopeWorkspaceId}
          workspaceName={workspaceName}
          close={close}
          changed={onRefreshNative}
        />
      ),
      {
        title: t("library.agents.batch"),
        sub: [
          hostName,
          workspaceName ?? t("library.scope.global"),
          searchAll && search ? t("library.assignment.allKinds") : title,
          t("library.wysiwyg.selectedCount", { count: ids.length }),
          ...(entries.length > ids.length ? [t("library.bulk.skip", { count: entries.length - ids.length })] : []),
        ]
          .filter(Boolean)
          .join(" · "),
        cls: "lib-ac-dialog",
      },
    );
  };

  const batchRowTargets = (entry: LibraryEntry, enabled: boolean) => {
    const targets = Array.from(targetCatalog.values())
      .filter((agent) =>
        enabled
          ? !targetEligibility(agent, entry.resource, scope.scopeWorkspaceId, nativeStatus?.full) &&
            !resolveLibraryTarget(entry, scope.scopeWorkspaceId, agent.id).enabled
          : resolveLibraryTarget(entry, scope.scopeWorkspaceId, agent.id).enabled,
      )
      .map((a) => a.id);
    if (targets.length) showBatch([entry], { targets, action: enabled ? "enable" : "disable" });
  };
  const manageGroup = (name: string, anchor: HTMLElement) => {
    const members = all.filter((e) => e.resource.kind === "skill" && e.group === name);
    const open = (action: "group" | "ungroup") =>
      overlays.dialog(
        (close) => (
          <BulkReview
            action={action}
            wholeGroup={name}
            close={close}
            selected={members}
            workspaceId={scope.scopeWorkspaceId}
            batchEdit={canGroup}
            impact={(entries) => impact(entries, false)}
            onComplete={() => {}}
          />
        ),
        {
          title: t(action === "group" ? "library.scope.rename" : "library.scope.dissolve"),
          sub: [hostName, name, t("library.wysiwyg.selectedCount", { count: members.length })]
            .filter(Boolean)
            .join(" · "),
          cls: "lib-bulk-dialog",
        },
      );
    overlays.menu(
      anchor,
      [
        {
          label: t("library.scope.selectGroup", { count: members.length }),
          icon: "checks",
          run: () => {
            setSelectMode(true);
            resetSelection(new Set(members.map((e) => e.id)));
            setOnlySelected(true);
          },
        },
        ...(canGroup
          ? [
              { label: t("library.scope.rename"), run: () => open("group") },
              { label: t("library.scope.dissolve"), run: () => open("ungroup") },
            ]
          : []),
      ],
      { align: "end" },
    );
  };

  // Build clean overflow menu items tailored to this resource kind (replaces 5-6 noisy header buttons!)
  const extraMenuItems: MenuItem[] = [];
  if (!gallery && items.length > 1) {
    extraMenuItems.push({
      label: t("wb.sort"),
      icon: "sort",
      submenu: (
        [
          { id: "name", label: t("wb.sort.name") },
          { id: "updated", label: t("history.sort.updated") },
          { id: "created", label: t("history.sort.created") },
          { id: "source", label: t("history.sources") },
          ...(kind === "instruction" ? [{ id: "manual" as const, label: t("wb.sort.manual") }] : []),
        ] as const
      ).map((x) => ({ label: x.label, checked: sort === x.id, run: () => setSort(x.id) })),
    });
  }
  if (kind === "skill") {
    if (host.client.librarySkillsUpdates) {
      extraMenuItems.push({
        label: t("library.skill.checkUpdates"),
        icon: "reload",
        disabled: checkingUpdates,
        run: () => void checkSkillUpdates(),
      });
    }
    if (goneSkillsCount > 0 && host.client.librarySkillsRemoveGone) {
      extraMenuItems.push({
        label: t("library.skill.cleanGone", { count: goneSkillsCount }),
        icon: "trash",
        disabled: cleaningGone,
        run: () => void cleanGoneSkills(),
      });
    }
    if (host.client.libraryPackageImport) {
      extraMenuItems.push({
        label: t("library.skill.importPkg"),
        icon: "importData",
        run: () => void importLocalPackage(),
      });
    }
  }
  if (kind === "mcp") {
    if (host.client.libraryMcpCheck && items.length > 0) {
      extraMenuItems.push({
        label: t("library.mcp.checkAll"),
        icon: "checks",
        disabled: checkingMcpIds.size > 0,
        run: () => void checkMcpServers(),
      });
    }
  }
  if (kind === "profile" || kind === "suite") {
    if (host.client.libraryPackagesProbe && host.client.libraryPackagesInstall) {
      extraMenuItems.push({
        label: t("library.pkg.installBtn"),
        icon: "download",
        run: () =>
          overlays.dialog(
            (close) => (
              <PackageInstallModal
                defaultKinds={kind === "profile" ? ["profile"] : ["suite", "profile"]}
                onInstalled={onRefreshNative}
                close={close}
              />
            ),
            { title: t("library.pkg.installTitle"), cls: "wide library-editor-dialog" },
          ),
      });
    }
    if (host.client.libraryPackageImport) {
      extraMenuItems.push({
        label: t("library.skill.importPkg"),
        icon: "importData",
        run: () => void importLocalPackage(),
      });
    }
  }

  const renderRow = (entry: LibraryEntry) => {
    const entryKind = entry.resource.kind;
    const isSuite = entryKind === "suite";
    const suiteOpen = !selectMode && isSuite && (expandedSuite === entry.id || shown.length === 1);
    const mcpOpen = entryKind === "mcp" && expandedMcp === entry.id;
    return (
      <LibraryEntryRow
        key={entry.id}
        entry={entry}
        isSuite={isSuite}
        suiteOpen={suiteOpen}
        mcpOpen={mcpOpen}
        scopeWorkspaceId={scope.scopeWorkspaceId}
        workspaceName={scope.isGlobal ? null : (scope.workspace?.name ?? null)}
        targetExecutors={targetExecutors}
        focused={focused}
        nativeStatus={nativeStatus?.full}
        sharedSkillsDir={settings.nativeSync.sharedAgentsSkillsDir}
        mcpRouterEnabled={settings.mcpRouter.enabled}
        selectMode={selectMode}
        selected={selectedIds.has(entry.id)}
        onToggleSelect={(range) => {
          const anchor = range ? anchorId.current : null;
          const ordered = rangeIds(entry);
          const next = selectRange(new Set(selected.map((e) => e.id)), ordered, entry.id, anchor);
          if (!range || !anchor || !ordered.includes(anchor)) anchorId.current = entry.id;
          if (!next.size) setOnlySelected(false);
          setSelectedIds(next);
        }}
        mutation={mutation}
        mcpHealth={entryKind === "mcp" ? mcpHealthMap.get(entry.id) : undefined}
        mcpMissing={checks.round?.get(entry.id)?.status === "missing"}
        mcpChecking={entryKind === "mcp" ? checkingMcpIds.has(entry.id) : false}
        skillHasUpdate={entryKind === "skill" ? skillUpdateIds.has(entry.id) : false}
        composioStatus={kind === "mcp" ? composioStatus : null}
        onOpenConnectors={kind === "mcp" ? openConnectors : undefined}
        onCheckMcp={entryKind === "mcp" ? () => void checkMcpServers([entry.id]) : undefined}
        onToggleMcp={entryKind === "mcp" ? () => setExpandedMcp(mcpOpen ? null : entry.id) : undefined}
        onToggleMcpPolicy={entryKind === "mcp" ? () => void toggleMcpPolicy(entry) : undefined}
        onAfterMcpToggle={entryKind === "mcp" ? () => void refreshMcpStatus(false) : undefined}
        onOpenSkillFiles={
          entryKind === "skill" && host.client.librarySkillFiles
            ? () =>
                overlays.dialog((closeFiles) => <SkillFilesModal entry={entry} close={closeFiles} />, {
                  title: t("library.skill.filesTitle", { name: entry.resource.name }),
                  cls: "wide library-editor-dialog lib-files-dialog",
                })
            : undefined
        }
        onToggleSuite={() => setExpandedSuite(suiteOpen ? null : entry.id)}
        onEdit={() => openEditor(entry)}
        onRead={() =>
          overlays.dialog(
            (close) => (
              <ResourceReader
                entryId={entry.id}
                workspace={scope.scopeWorkspaceId}
                agent={focused}
                status={nativeStatus?.full}
                close={close}
              />
            ),
            { title: entry.resource.name, cls: "wide library-editor-dialog lr-dialog" },
          )
        }
        onHistory={() => openRevisions(entry)}
        onTestHook={entryKind === "hook" ? () => openEditor(entry, "test") : undefined}
        onTogglePause={() => void pauseResource(entry)}
        onToggleOffHere={() =>
          void mutation
            .performItem(`${entry.id}:offHere`, {
              type: "library.setOffHere",
              commandId: newCommandId(),
              entryId: entry.id,
              offHere: !entry.offHere,
            })
            .then((ok) => {
              if (ok) onRefreshNative();
            })
        }
        onReview={() => onOpenNativeSync("conflicts")}
        onBatchRow={(enabled) => void batchRowTargets(entry, enabled)}
        onRemove={() => handleRemoveEntry(entry)}
        onSetTarget={(e, ex, en, inh) => void setTarget(e, ex, en, inh)}
      />
    );
  };

  const isGalleryKind = kind === "suite" || kind === "profile";
  const byAgent = viewMode === "agent" && !isGalleryKind && !selectMode;
  const headerPrimaryCount = focused
    ? shown.length
    : isGalleryKind
      ? (sectionDetail?.total ?? items.length)
      : (sectionDetail?.managed ?? items.length);
  const headerDiscoveredCount = focused ? 0 : (sectionDetail?.discovered ?? 0);
  const headerBuiltinCount = focused ? 0 : (sectionDetail?.builtin ?? 0);
  const headerCountTip =
    formatSectionCountTip(sectionDetail, t) ??
    (!isGalleryKind && headerPrimaryCount > 0
      ? t("library.count.summary", { managed: headerPrimaryCount })
      : undefined);
  const supportsAssignment = kind !== "suite" || !!(searchAll && search);

  const builtinCatalog = useBuiltinSkillSearch(kind === "skill", search);
  const discovered = useMemo(() => {
    const groups = focused
      ? aggregateNativeInventory(
          unmanagedSummary.allGroups.flatMap((group) =>
            group.occurrences.filter((item) => item.executor === focused.id),
          ),
        )
      : unmanagedSummary.allGroups;
    return groups.filter(
      (item) =>
        item.kind === kind &&
        (!search ||
          [item.name, item.summary, ...item.aliases, ...item.sources].some((value) =>
            value.toLowerCase().includes(search),
          )),
    );
  }, [kind, search, unmanagedSummary.allGroups, focused]);

  const discovery =
    !scope.isGlobal && discovered.length ? (
      <div className="lib-ac-empty">
        <Icon name="globe" cls="sm" />
        <span>{t("library.count.discoveredHint", { count: discovered.length })}</span>
        <button type="button" className="btn sm" onClick={() => scope.setScope("global")}>
          {t("library.scope.global")}
        </button>
      </div>
    ) : (
      <InYourAgentsSection
        groups={discovered}
        filtered={!!search}
        loading={unmanagedSummary.loading}
        onRefresh={unmanagedSummary.refreshInventory}
        onChanged={onRefreshNative}
      />
    );

  return (
    <section ref={pageRef} className="doc library-page">
      <div className="head-row">
        <div className="lib-head-title-group">
          <h1>{title}</h1>
          {headerSwitch}
          {headerPrimaryCount > 0 ? (
            <span className="orch-pill is-muted num" title={headerCountTip}>
              {headerPrimaryCount}
            </span>
          ) : null}
          {headerDiscoveredCount > 0 ? (
            <span className="orch-pill is-muted lib-header-hint-pill" title={headerCountTip}>
              {t("library.count.discoveredHint", { count: headerDiscoveredCount })}
            </span>
          ) : !isGalleryKind && headerPrimaryCount === 0 && headerBuiltinCount > 0 ? (
            <span className="orch-pill is-muted lib-header-hint-pill" title={headerCountTip}>
              {t("library.count.builtin", { count: headerBuiltinCount })}
            </span>
          ) : null}
        </div>
        {!selectMode ? (
          <div className="acts">
            {management.remote && currentHost ? (
              <button className="btn sm" type="button" onClick={() => openManagement(api)}>
                {t(management.trust ? "management.manage" : "management.access")}
              </button>
            ) : null}
            {supportsAssignment && scope.workspace ? (
              <EffectivePreviewButton
                workspaceId={scope.workspace.id}
                initialSection={kind}
                focusedExecutor={focused?.id}
                nativeStatus={nativeStatus?.full}
              />
            ) : null}
            {kind === "skill" || kind === "mcp" ? (
              <button
                type="button"
                className="btn sm"
                onClick={() => onOpenMarket(kind === "skill" ? "skills" : "mcp")}
              >
                <Icon name="globe" cls="xs" />
                <span>{t("library.section.market")}</span>
              </button>
            ) : null}
            {kind === "skill" || kind === "profile" || kind === "suite" ? (
              <button
                type="button"
                className="btn sm lib-author-trigger"
                disabled={mutation.locked}
                aria-haspopup="dialog"
                onClick={() =>
                  overlays.dialog((close) => <AuthorWithAgent kind={kind} close={close} />, {
                    title: t("library.author.create"),
                    cls: "wiz",
                  })
                }
              >
                <Icon name="sparkles" cls="xs" />
                {t("library.author.create")}
              </button>
            ) : null}
            <button
              type="button"
              className="btn primary lib-add-item"
              aria-label={t(`library.add.${kind}`)}
              title={t(`library.add.${kind}`)}
              onClick={() => openEditor()}
              disabled={mutation.locked}
            >
              <Icon name="plus" cls="sm" />
              <span>{t(`library.add.${kind}`)}</span>
            </button>
          </div>
        ) : null}
      </div>

      {connection === "connecting" && !workspaces.length ? (
        <SurfacePending variant="inline" labelKey="library.loading" />
      ) : null}
      {connection !== "live" && connection !== "connecting" ? (
        <div className="notice" role="status">
          {t("library.offline")}
        </div>
      ) : null}

      <input
        ref={bundleInputRef}
        type="file"
        accept=".json,application/json"
        hidden
        className="lib-hidden-file-input"
        onChange={(e) => void handleImportBundleFile(e)}
      />
      <LibraryTopChrome
        query={query}
        onQueryChange={(q) => {
          setOnlySelected(false);
          setQuery(q);
        }}
        onClearSearch={clearSearch}
        searchAll={searchAll}
        onToggleSearchAll={() => setSearchAll((v) => !v)}
        showScope={supportsAssignment}
        agentControls={
          !byAgent && supportsAssignment ? (
            <>
              <AgentFilterButton
                catalog={targetCatalog}
                value={focused?.id ?? ""}
                choose={chooseAgent}
                entries={matching}
                workspaceId={scope.scopeWorkspaceId}
              />
              {!selectMode && assignableCount > 0 ? (
                <button
                  className="btn sm lib-ac-batch"
                  aria-label={hiddenCount ? undefined : t("library.agents.batch")}
                  type="button"
                  disabled={mutation.locked || mutation.pendingKeys.size > 0}
                  onClick={() => showBatch(activeShown)}
                >
                  <Icon name="checks" cls="sm" />
                  {t("library.scope.assignCount", { count: assignableCount })}
                  {hiddenCount ? (
                    <span className="lib-fold-count">{t("library.scope.collapsed", { count: hiddenCount })}</span>
                  ) : null}
                </button>
              ) : null}
              {!selectMode && shown.length > 0 ? (
                <button
                  type="button"
                  className="btn sm lib-select-start"
                  onClick={() => {
                    resetSelection(new Set());
                    setSelectMode(true);
                  }}
                >
                  {t("library.wysiwyg.select")}
                </button>
              ) : null}
            </>
          ) : null
        }
        nativeStatus={nativeStatus}
        showViewSwitch={supportsAssignment && !isGalleryKind && !selectMode}
        unmanagedCount={
          !byAgent && kind !== "suite" && !focused && scope.isGlobal ? unmanagedSummary.totalActionable : 0
        }
        onOpenBringIn={kind === "suite" ? undefined : () => onOpenNativeSync("inventory")}
        onOpenNativeSync={supportsAssignment && !management.remote ? () => onOpenNativeSync("sync") : undefined}
        onOpenBackups={kind === "suite" ? undefined : () => onOpenNativeSync("conflicts")}
        onExportBundle={() => void exportLibraryBundle()}
        onImportBundle={() => bundleInputRef.current?.click()}
        selectMode={selectMode}
        onToggleSelectMode={
          !byAgent && (shown.length > 0 || selectMode)
            ? () => {
                setSelectMode(!selectMode);
                resetSelection(new Set());
              }
            : undefined
        }
        extraMenuItems={extraMenuItems}
      />

      {focused && !byAgent ? (
        <div className="lib-ac-context">
          <button
            type="button"
            className="lib-ac-mode"
            aria-pressed={includeOthers}
            onClick={() => setIncludeOthers(!includeOthers)}
          >
            <Icon name={includeOthers ? "check" : "plus"} cls="xs" />
            {t("library.agents.include")}
          </button>
        </div>
      ) : null}
      {kind === "mcp" && scope.isGlobal && host.client.libraryMcpRouterStatus ? (
        <div className="lib-ac-router">
          <Icon name="link" cls="sm" />
          <span>
            <strong>{t("library.mcp.routerTitle")}</strong>
            <small>{t("library.mcp.routerDesc")}</small>
          </span>
          {settings.mcpRouter.enabled && host.client.libraryMcpRouterConnect ? (
            <button
              type="button"
              className="btn sm"
              onClick={() =>
                overlays.dialog((close) => <McpConnectModal close={close} />, {
                  title: t("library.mcp.connectTitle"),
                  cls: "wide library-editor-dialog",
                })
              }
            >
              {t("library.mcp.connectTitle")}
            </button>
          ) : null}
          <button
            type="button"
            className={settings.mcpRouter.enabled ? "switch on" : "switch"}
            role="switch"
            aria-checked={settings.mcpRouter.enabled}
            aria-label={t("library.mcp.routerTitle")}
            disabled={mutation.locked}
            onClick={() =>
              void mutation.perform({
                type: "library.settings.update",
                commandId: newCommandId(),
                settings: { ...settings, mcpRouter: { ...settings.mcpRouter, enabled: !settings.mcpRouter.enabled } },
              })
            }
          />
        </div>
      ) : null}
      {kind === "instruction" && currentProject && nativeStatus?.full?.supportsInstructionProtection ? (
        <ProjectWriteScope project={currentProject} changed={onRefreshNative} />
      ) : null}
      {inlineConflicts.length > 0 ? (
        <div className="lib-conflict-banner lib-conflict-inline" role="alert">
          {inlineConflicts.length === 1 && inlineConflicts[0]?.instructionIssue ? null : (
            <div className="lib-conflict-banner-head">
              <div className="lib-inline-title">
                <span className="lib-sync-dot is-warn-dot" aria-hidden="true" />
                <strong>{t("library.wysiwyg.conflictBanner", { count: inlineConflicts.length })}</strong>
              </div>
              <button type="button" className="btn xs" onClick={() => onOpenNativeSync("conflicts")}>
                {t("library.nativeSync.tab.conflicts")}
              </button>
            </div>
          )}
          <div className="lib-conflict-quick-list">
            {inlineConflicts.map((p) => {
              const busy = resolvingConflictId !== null;
              if (p.workspaceId && p.instructionIssue)
                return (
                  <InstructionConflict
                    key={p.id}
                    problem={p}
                    status={nativeStatus?.full}
                    disabled={busy || mutation.locked}
                    onResolve={(action) => void resolveInlineConflict(p.id, action, p.name)}
                    onRetry={() => void resolveInlineConflict(p.id, "retry", p.name)}
                    onEdit={() => {
                      clearSearch();
                      setSelectMode(false);
                      setSelectedIds(new Set());
                      setIncludeOthers(true);
                      setCollapsedGroups(new Set());
                    }}
                  />
                );
              const isCopyEdit = !p.workspaceId && !p.nativeAsset && p.kind === "skill" && p.code === "user_modified";
              return (
                <div key={p.id} className="lib-conflict-quick-row">
                  <span className="lib-sync-agent-id">
                    <ExecLogo executor={p.executor} />
                    <strong className="mono">{p.name}</strong>
                    <span className="dim ell">{p.message}</span>
                  </span>
                  <div className="acts">
                    {isCopyEdit ? (
                      <button
                        type="button"
                        className="btn xs primary"
                        disabled={busy}
                        onClick={() => void resolveInlineConflict(p.id, "take_edits", p.name)}
                      >
                        {busy ? <span className="spin" /> : <Icon name="importData" cls="xs" />}
                        <span>{t("library.wysiwyg.conflictOneClick")}</span>
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className={`btn xs${isCopyEdit ? "" : " primary"}`}
                      disabled={busy}
                      onClick={() => void resolveInlineConflict(p.id, "use_ramulus", p.name)}
                    >
                      {t("library.nativeSync.useRamulus")}
                    </button>
                    <button
                      type="button"
                      className="btn xs ghost"
                      disabled={busy}
                      onClick={() => void resolveInlineConflict(p.id, "keep_mine", p.name)}
                    >
                      {t("library.nativeSync.keepMine")}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      ) : null}

      {hooksDisabledAgents.length > 0 ? (
        <div className="lib-conflict-banner" role="status">
          <div className="lib-inline-title">
            <Icon name="info" cls="xs" />
            <span>{t("library.wysiwyg.hooksDisabledWarn", { agents: hooksDisabledAgents.join(", ") })}</span>
          </div>
          <button type="button" className="btn xs" onClick={() => onOpenNativeSync("sync")}>
            {t("library.nativeSync.tab.sync")}
          </button>
        </div>
      ) : null}

      {selectMode ? (
        <BulkSelection
          selected={selected}
          matches={selectionMatches}
          focused={focused}
          status={nativeStatus?.full}
          hostName={hostName}
          filterIds={new Set(filtered.map((e) => e.id))}
          collapsedCount={hiddenCount}
          only={showSelection}
          setOnly={setOnlySelected}
          setIds={resetSelection}
          workspaceId={scope.scopeWorkspaceId}
          batchEdit={canGroup}
          locked={mutation.locked || !!mutation.pendingKeys.size}
          showBatch={showBatch}
          impact={(entries) => impact(entries, false)}
          onCheck={
            host.client.libraryMcpCheck && connection === "live" && !checkingMcpIds.size
              ? (ids) => void checkMcpServers(ids)
              : undefined
          }
          onCopyMcp={
            owner === primary
              ? (entries) =>
                  overlays.dialog(
                    (close) => (
                      <ProjectCopy
                        entries={entries}
                        status={nativeStatus?.full}
                        workspaceId={scope.scopeWorkspaceId}
                        close={close}
                      />
                    ),
                    { title: t("library.scope.copyMcp"), cls: "wide lib-config-dialog" },
                  )
              : undefined
          }
          onExport={(entries) => void exportLibraryBundle(entries)}
          onComplete={(pending) => {
            resetSelection(pending);
            if (!pending.size) setSelectMode(false);
            onRefreshNative();
          }}
        />
      ) : null}
      {byAgent ? (
        <ByAgentView
          nativeStatus={nativeStatus}
          query={query}
          onEditEntry={(entry) => openEditor(entry)}
          onSwitchToItems={() => setViewMode("item")}
          onChanged={onRefreshNative}
        />
      ) : gallery && kind === "suite" ? (
        <>
          <LibraryError mutation={mutation} />
          <SuiteGallery
            selection={gallerySelection}
            onMatches={reportMatches}
            query={query}
            customEntries={items}
            onOpenWizard={(entry) => openEditor(entry)}
            onOpenRouting={() => api.ui.getState().set((s) => ({ filter: { ...s.filter, "library:sec": "routing" } }))}
            onStartChat={startChatWithSuite}
            onClearQuery={clearSearch}
            onRemoveEntry={handleRemoveEntry}
          />
        </>
      ) : gallery && kind === "profile" ? (
        <>
          <LibraryError mutation={mutation} />
          <ProfileGallery
            selection={gallerySelection}
            onMatches={reportMatches}
            query={query}
            hasDiscoveredMatches={!!search && discovered.length > 0}
            customEntries={items}
            scopeWorkspaceId={scope.scopeWorkspaceId}
            workspaceName={scope.isGlobal ? null : (scope.workspace?.name ?? null)}
            targetExecutors={targetExecutors}
            nativeStatus={nativeStatus?.full}
            mutation={mutation}
            onOpenWizard={(entry) => openEditor(entry)}
            onOpenHistory={openRevisions}
            onTogglePause={(entry) => void pauseResource(entry)}
            onRemoveEntry={handleRemoveEntry}
            onSetTarget={(e, ex, en, inh) => void setTarget(e, ex, en, inh)}
            onClearQuery={clearSearch}
          />
          {!selectMode ? discovery : null}
          {!selectMode && !search ? (
            <ProjectSyncSection
              globalContext={scope.isGlobal}
              filterKind="profile"
              focusWorkspaceId={scope.scopeWorkspaceId}
              onChanged={onRefreshNative}
            />
          ) : null}
        </>
      ) : (
        <>
          {kind === "instruction" && !focused && !selectMode ? (
            <InstructionSetsBar guarded={!!nativeStatus?.full?.supportsInstructionSetPreview} />
          ) : null}

          {kind === "skill" && !selectMode ? (
            <SkillUpdatesStrip report={skillUpdates} onRefresh={() => void checkSkillUpdates()} />
          ) : null}

          <LibraryError mutation={mutation} />

          {checks.round ? (
            <CheckSummary
              items={checks.round}
              entries={all}
              online={connection === "live"}
              close={checks.dismiss}
              check={(ids) => void checkMcpServers(ids)}
              select={(ids) => {
                resetSelection(new Set(ids));
                setSelectMode(true);
                setOnlySelected(true);
              }}
            />
          ) : null}
          {activeShown.length > 0 ? (
            skillGroups ? (
              <div className="lib-sync-stack">
                {skillGroups.grouped.map(([groupName, groupItems]) => {
                  const collapsed = !showSelection && collapsedGroups.has(groupName);
                  return (
                    <div key={groupName} className="lib-skill-group">
                      <div className="lib-skill-group-head">
                        {selectMode ? (
                          <SelectGroup
                            rows={groupItems}
                            selected={selectedIds}
                            setIds={resetSelection}
                            name={groupName}
                          />
                        ) : null}
                        <button
                          type="button"
                          className="lib-group-toggle"
                          aria-expanded={!collapsed}
                          onClick={() =>
                            setCollapsedGroups((prev) => {
                              const next = new Set(prev);
                              if (next.has(groupName)) next.delete(groupName);
                              else next.add(groupName);
                              return next;
                            })
                          }
                        >
                          <span className={`lib-chev${!collapsed ? " is-open" : ""}`} aria-hidden="true">
                            <Icon name="chev" cls="xs" />
                          </span>
                          <strong className="mono">{groupName}</strong>
                          <span className="orch-pill is-muted num">{groupItems.length}</span>
                        </button>
                        <GroupTargets
                          entries={groupItems}
                          label={t("library.groupAria", { name: groupName })}
                          workspaceId={scope.scopeWorkspaceId}
                          status={nativeStatus?.full}
                          disabled={mutation.locked}
                          onOpen={selectMode ? undefined : () => showBatch(groupItems)}
                          sharedDir={settings.nativeSync.sharedAgentsSkillsDir}
                        />
                        {!selectMode ? (
                          <button
                            type="button"
                            className="ibtn sm"
                            aria-label={[t("common.more"), groupName].join(" · ")}
                            aria-haspopup="menu"
                            disabled={mutation.locked}
                            onClick={(e) => manageGroup(groupName, e.currentTarget)}
                          >
                            <Icon name="more" cls="xs" />
                          </button>
                        ) : null}
                      </div>
                      <div
                        className={`lib-collapse-grid${!collapsed ? " is-open" : ""}`}
                        aria-hidden={collapsed || undefined}
                        inert={collapsed || undefined}
                      >
                        <div className="lib-collapse-inner">
                          <ul className="library-rows lib-group-rows">{groupItems.map(renderRow)}</ul>
                        </div>
                      </div>
                    </div>
                  );
                })}
                {skillGroups.ungrouped.length > 0 ? (
                  <ul className="library-rows">{skillGroups.ungrouped.map(renderRow)}</ul>
                ) : null}
              </div>
            ) : (
              <ul className="library-rows">{activeShown.map(renderRow)}</ul>
            )
          ) : selectMode ? (
            !turnedOffShown.length ? (
              <p className="empty-note">{t("library.noMatches")}</p>
            ) : null
          ) : focused && !includeOthers && !turnedOffShown.length ? (
            <div className="lib-ac-empty">
              <Icon name="agent" />
              <span>{search ? t("library.noMatches") : t("library.byAgent.empty", { agent: focused.name })}</span>
              {search ? (
                <button type="button" className="btn sm" onClick={clearSearch}>
                  {t("right.clearFilter")}
                </button>
              ) : null}
            </div>
          ) : turnedOffShown.length === 0 &&
            discovered.length === 0 &&
            (!search || builtinCatalog.matches.length === 0) &&
            (connection === "live" || items.length) &&
            !(isGalleryKind && !focused && !search) &&
            !(management.remote && kind === "skill" && !focused && !search && builtinCatalog.builtins.length > 0) ? (
            unmanagedSummary.error && unmanagedSummary.retryable && kind !== "suite" ? (
              <div role="alert" className="notice err">
                <span>{unmanagedSummary.error}</span>
                <button type="button" className="btn sm" onClick={() => void unmanagedSummary.refreshInventory()}>
                  {t("common.retry")}
                </button>
              </div>
            ) : unmanagedSummary.loading && kind !== "suite" ? (
              <SurfacePending variant="lines" labelKey="library.loading" />
            ) : !search && kind === "skill" && headerBuiltinCount > 0 ? (
              <div className="lib-empty-compact" role="status">
                <div className="lib-empty-compact-lead">
                  <span className="library-tile" aria-hidden="true">
                    <Icon name="sparkles" cls="sm" />
                  </span>
                  <div className="lib-empty-compact-copy">
                    <strong>{t("library.empty.builtinOnlyTitle")}</strong>
                    <p className="dim">{t("library.empty.builtinOnlyBody", { count: headerBuiltinCount })}</p>
                  </div>
                </div>
                <div className="acts lib-empty-compact-acts">
                  <button type="button" className="btn sm primary" onClick={() => onOpenMarket("skills")}>
                    <Icon name="globe" cls="xs" />
                    <span>{t("library.market.browseCta")}</span>
                  </button>
                  <button type="button" className="btn sm" onClick={() => openEditor()} disabled={mutation.locked}>
                    <Icon name="plus" cls="xs" />
                    <span>{t("library.add.skill")}</span>
                  </button>
                </div>
              </div>
            ) : (
              <EmptyState
                surface="doc"
                scene={search ? "search" : "library"}
                title={search ? t("library.noMatches") : t("library.emptyTitle", { section: title })}
                body={!search ? (mutation.canWrite ? t(`library.start.${kind}`) : t("management.viewOnly")) : undefined}
                actions={
                  search ? (
                    <button type="button" className="btn sm" onClick={clearSearch}>
                      {t("right.clearFilter")}
                    </button>
                  ) : !mutation.canWrite ? undefined : (
                    <div className="acts">
                      {kind === "skill" || kind === "mcp" ? (
                        <button
                          type="button"
                          className="btn primary"
                          onClick={() => onOpenMarket(kind === "skill" ? "skills" : "mcp")}
                        >
                          <Icon name="globe" cls="sm" />
                          <span>{t("library.market.browseCta")}</span>
                        </button>
                      ) : null}
                      <button
                        type="button"
                        className={kind === "skill" || kind === "mcp" ? "btn" : "btn primary"}
                        onClick={() => openEditor()}
                        disabled={mutation.locked}
                      >
                        <Icon name="plus" cls="sm" />
                        <span>{t(`library.add.${kind}`)}</span>
                      </button>
                    </div>
                  )
                }
              />
            )
          ) : null}

          {turnedOffShown.length > 0 ? (
            <section className="lib-turned-off-section">
              {selectMode ? (
                <SelectGroup
                  name={t("library.paused")}
                  rows={turnedOffShown}
                  selected={selectedIds}
                  setIds={resetSelection}
                />
              ) : null}
              <button
                type="button"
                className="lib-group-toggle"
                aria-expanded={turnedOffOpen}
                onClick={() => (search ? setTurnedOffMatchesOpen : setTurnedOffExpanded)(!turnedOffOpen)}
              >
                <span className={`lib-chev${turnedOffOpen ? " is-open" : ""}`} aria-hidden="true">
                  <Icon name="chev" cls="xs" />
                </span>
                <span>{t("library.wysiwyg.turnedOff", { count: turnedOffShown.length })}</span>
              </button>
              <div
                className={`lib-collapse-grid${turnedOffOpen ? " is-open" : ""}`}
                aria-hidden={!turnedOffOpen || undefined}
                inert={!turnedOffOpen || undefined}
              >
                <div className="lib-collapse-inner">
                  <ul className="library-rows">{turnedOffShown.map(renderRow)}</ul>
                </div>
              </div>
            </section>
          ) : null}

          {kind === "skill" && !focused && !selectMode ? (
            <BuiltinSkillsSection catalog={builtinCatalog} onOpenNativeSync={onOpenNativeSync} />
          ) : null}

          {!search &&
          !selectMode &&
          (kind === "skill" || kind === "mcp" || kind === "hook" || kind === "instruction" || kind === "profile") ? (
            <ProjectSyncSection
              globalContext={scope.isGlobal}
              focusWorkspaceId={scope.scopeWorkspaceId}
              filterKind={kind}
              agentId={focused?.id}
              onChanged={onRefreshNative}
            />
          ) : null}

          {kind !== "suite" && !selectMode ? discovery : null}

          {!search && !selectMode && (kind === "mcp" || kind === "skill") ? (
            <CategoryDiscovery
              key={JSON.stringify([scope.scopeWorkspaceId, requestedAgent])}
              onOpenMarket={onOpenMarket}
              kind={kind === "mcp" ? "mcp" : "skills"}
              nativeStatus={nativeStatus}
              onAfterInstall={onRefreshNative}
            />
          ) : null}
        </>
      )}
    </section>
  );
});

function CompanionDirectoryCard({
  companion,
  hostName,
  library,
  defaults,
  config,
  onOpen,
}: {
  companion: CompanionSummary;
  hostName: string;
  library: readonly LibraryEntry[];
  defaults: HostCompanionDefaults | null;
  config: CompanionInstanceConfig | null | undefined;
  onOpen: () => void;
}) {
  const t = useT();
  const available = useMemo(
    () =>
      library.filter(
        (entry) =>
          !entry.disabled && !entry.offHere && (entry.resource.kind === "skill" || entry.resource.kind === "mcp"),
      ),
    [library],
  );
  const ownBindings = config?.libraryBindings ?? [];
  const sharedBindings = defaults?.libraryBindings ?? [];
  const enabled = available.filter((entry) =>
    isCompanionLibraryEntryEnabled(sharedBindings, ownBindings, entry.id),
  ).length;

  return (
    <article className="lib-companion-card" data-companion-id={companion.companionId}>
      <button type="button" className="lib-companion-card-main" onClick={onOpen}>
        <span className="lib-companion-avatar">
          <CompanionAvatar appearance={companion.appearance} companionId={companion.companionId} size={54} />
        </span>
        <span className="lib-companion-card-copy">
          <span className="lib-companion-card-name-row">
            <strong>{companion.name}</strong>
            {companion.isPrimary ? <span className="tag">{t("companion.primary.badge")}</span> : null}
          </span>
          <span className="lib-companion-card-host">
            <Icon name="work" cls="xs" />
            <span>{hostName}</span>
          </span>
          <span className="lib-companion-card-meta">
            <Icon name="link" cls="xs" />
            <span>
              {enabled} / {available.length} {t("companion.view.capabilities")}
            </span>
          </span>
        </span>
        <Icon name="chev" cls="sm" />
      </button>
      <button type="button" className="btn sm ghost lib-companion-card-action" onClick={onOpen}>
        <Icon name="sliders" cls="xs" />
        <span>{t("companion.view.capabilities")}</span>
      </button>
    </article>
  );
}

function CompanionDirectoryPage() {
  const api = useShell();
  const t = useT();
  const { allCompanions, hostSources, hostDefaults } = useCompanionsDirectory();
  const library = useHostTree((state) => state.library);
  const companionConfigs = useHostTree((state) => state.companionConfigs ?? {});

  const hostNames = useMemo(() => {
    const names = new Map<string, string>();
    for (const source of hostSources) {
      const id = source.host?.id ?? source.key;
      names.set(id, source.alias ?? source.name ?? source.host?.name ?? source.key);
    }
    return names;
  }, [hostSources]);

  const openCompanion = useCallback(
    (companionId: string) => {
      openCompanionViewTab(api, "capabilities", { companionId });
    },
    [api],
  );
  const openLibrary = useCallback(() => {
    api.go("library");
    api.ui.getState().set((state) => ({
      filter: { ...state.filter, "library:sec": "companions" },
    }));
  }, [api]);

  return (
    <section className="doc library-page lib-companions-page" data-library-section="companions">
      <div className="head-row">
        <div className="lib-head-title-group">
          <h1>{t("library.section.companions")}</h1>
        </div>
      </div>
      <p className="lead">{t("library.lead.companions")}</p>

      <nav className="lib-companions-path" aria-label={t("library.section.companions")}>
        <button type="button" className="lib-companions-path-step lib-companions-path-link" onClick={openLibrary}>
          <Icon name="folder" cls="xs" />
          <span>{t("rail.library")}</span>
        </button>
        <Icon name="chev" cls="xs" />
        <span className="lib-companions-path-step is-current">
          <Icon name="companion" cls="xs" />
          <span>{t("library.section.companions")}</span>
        </span>
      </nav>

      {allCompanions.length === 0 ? (
        <div className="lib-companions-empty">
          <Icon name="companion" cls="lg" />
          <strong>{t("companion.empty.title")}</strong>
          <span>{t("companion.create.title")}</span>
        </div>
      ) : (
        <div className="lib-companions-list">
          {allCompanions.map((companion) => (
            <CompanionDirectoryCard
              key={`${companion.hostId}:${companion.companionId}`}
              companion={companion}
              hostName={hostNames.get(companion.hostId) ?? t("companion.host.local")}
              library={library}
              defaults={hostDefaults}
              config={companionConfigs[companion.companionId]}
              onOpen={() => openCompanion(companion.companionId)}
            />
          ))}
        </div>
      )}
    </section>
  );
}

export function LibraryPage() {
  useEnsureDeferredSnapshot(true);
  const api = useShell();
  const t = useT();
  const host = useHostStore();
  const overlays = useOverlays();
  const tier = useFormTier();
  const rawSectionId = useRawLibrarySectionId();
  const section = useLibrarySection();
  const scope = useLibraryScope();
  const settings = useLibrarySettings();
  const { remote } = useTarget();
  const openSyncTrigger = useUi((s) => s.filter["library:openNativeSync"]);
  const title = t(section.titleKey);
  const lead = t(section.leadKey);
  // The kept-alive sections share one inventory subscription and one set of counts.
  const sectionCounts = useLibrarySectionCounts();
  const unmanagedSummary = useUnmanagedNativeSummary();

  const libraryRevision = useHostTree((state) => state.library.map((e) => `${e.id}@${e.revision}`).join(","));
  const nativeStatusRes = useHostResource<NativeSyncStatus>(
    host,
    host.client.libraryNativeStatus ? "library:nativeStatus" : null,
    (signal) =>
      host.client.libraryNativeStatus
        ? host.client.libraryNativeStatus(signal)
        : Promise.reject(new Error("libraryNativeStatus unavailable")),
    { staleTimeMs: 15_000, tags: ["library:native"] },
  );
  const nativeSyncStatus = nativeStatusRes.data;
  const refreshNativeStatus = useCallback(() => {
    host.resources?.invalidate("library:native");
    host.resources?.invalidate("library:plugins", { exact: true });
  }, [host.resources]);

  const nativeDepsRef = useRef<string | null>(null);
  const nativeDepsSig = JSON.stringify([settings.nativeSync, settings.activeInstructionSetId, libraryRevision]);
  useEffect(() => {
    if (nativeDepsRef.current === null) {
      nativeDepsRef.current = nativeDepsSig;
      return;
    }
    if (nativeDepsRef.current !== nativeDepsSig) {
      const timeout = setTimeout(() => {
        nativeDepsRef.current = nativeDepsSig;
        // Library edits update the file ledger and inventory. Keep plugin and connector
        // discovery warm while the operator adjusts several assignments.
        host.resources?.invalidate("library:nativeStatus", { exact: true });
        host.resources?.invalidate("library:nativeInventory", { exact: true });
      }, 600);
      return () => clearTimeout(timeout);
    }
  }, [nativeDepsSig, host.resources]);

  const nativeSummary = useMemo<NativeStatusSummary>(() => {
    if (!nativeSyncStatus) {
      return { enabled: settings.nativeSync.enabled, applied: 0, conflicts: 0, full: null };
    }
    const applied = nativeSyncStatus.executors.reduce((acc, e) => acc + e.appliedCount, 0);
    return {
      enabled: nativeSyncStatus.enabled,
      applied,
      conflicts: nativeSyncStatus.problems.length,
      ...(nativeSyncStatus.libraryDir ? { libraryDir: nativeSyncStatus.libraryDir } : {}),
      ...(nativeSyncStatus.skillsDir ? { skillsDir: nativeSyncStatus.skillsDir } : {}),
      ...(nativeSyncStatus.sharedSkillsDir ? { sharedSkillsDir: nativeSyncStatus.sharedSkillsDir } : {}),
      full: nativeSyncStatus,
    };
  }, [nativeSyncStatus, settings.nativeSync.enabled]);

  const openNativeSync = useCallback(
    (initialTab: "sync" | "conflicts" | "inventory" = "sync", options?: { includeBuiltins?: boolean }) => {
      if (remote) {
        openManagement(api);
        return;
      }
      overlays.dialog(
        (close) => (
          <NativeSyncModal
            initialTab={initialTab}
            focusBuiltins={options?.includeBuiltins}
            close={() => {
              refreshNativeStatus();
              close();
            }}
          />
        ),
        {
          title: t("library.nativeSync.title"),
          sub: t("library.nativeSync.sub"),
          cls: "wide library-editor-dialog",
        },
      );
    },
    [api, remote, overlays, refreshNativeStatus, t],
  );

  // A search may contain pasted configuration. Only the destination and kind belong in persisted filters.
  const [marketSearch, setMarketSearch] = useState<string | null>(null);
  const openMarket = useCallback(
    (marketKind: "skills" | "mcp", query?: string) => {
      setMarketSearch(query ?? null);
      api.ui.getState().set((s) => ({
        filter: { ...s.filter, "library:sec": "market", "library:marketKind": marketKind },
      }));
    },
    [api.ui],
  );

  useEffect(() => {
    if (!openSyncTrigger) return;
    api.ui.getState().set((s) => {
      const nextFilter = { ...s.filter };
      delete nextFilter["library:openNativeSync"];
      return { filter: nextFilter };
    });
    openNativeSync("sync", { includeBuiltins: openSyncTrigger === "builtins" });
  }, [api.ui, openNativeSync, openSyncTrigger]);

  const setSec = useCallback(
    (sec: string) => {
      api.ui.getState().set((s) => ({ filter: { ...s.filter, "library:sec": sec } }));
    },
    [api.ui],
  );

  const instructionsSwitch = useMemo(
    () => (
      <LibrarySegmentedTabs
        ariaLabel={t("library.section.instructions")}
        value={rawSectionId === "files" ? "files" : "instructions"}
        onChange={setSec}
        options={[
          { value: "instructions", label: t("library.instr.tabShared") },
          { value: "files", label: t("library.section.short.files") },
        ]}
      />
    ),
    [rawSectionId, setSec, t],
  );

  const suitesSwitch = useMemo(
    () => (
      <LibrarySegmentedTabs
        ariaLabel={t("library.section.suites")}
        value={rawSectionId === "routing" ? "routing" : "suites"}
        onChange={setSec}
        options={[
          { value: "suites", label: t("library.section.short.suites") },
          { value: "routing", label: t("library.section.short.routing") },
        ]}
      />
    ),
    [rawSectionId, setSec, t],
  );

  const scrollContainerRef = useRef<HTMLElement | null>(null);
  const bindScrollAnchor = useCallback((node: HTMLSpanElement | null) => {
    scrollContainerRef.current = node?.closest<HTMLElement>(".pane-body") ?? null;
  }, []);

  useLayoutEffect(() => {
    if (marketSearch === null) return;
    // Override the kept-alive panel's saved scroll position on an explicit Discover handoff.
    if (scrollContainerRef.current) scrollContainerRef.current.scrollTop = 0;
    setMarketSearch(null);
  }, [marketSearch]);

  const targetExecutors = useTargetExecutors(nativeSummary.full);

  const libraryOrder = useMemo(() => {
    const ids: string[] = [];
    for (const s of SECTIONS) {
      ids.push(s.id);
      if (s.id === "instructions") ids.push("files");
      if (s.id === "suites") ids.push("routing");
    }
    return ids;
  }, []);

  const activeLibraryKey = libraryOrder.includes(rawSectionId) ? rawSectionId : section.id;

  const libraryEntries = useMemo(
    () =>
      libraryOrder.map((key) => {
        const sec =
          key === "files"
            ? SECTIONS.find((s) => s.id === "instructions")
            : key === "routing"
              ? SECTIONS.find((s) => s.id === "suites")
              : SECTIONS.find((s) => s.id === key);
        const secTitle = sec ? t(sec.titleKey) : title;
        const secLead = sec ? t(sec.leadKey) : lead;
        return {
          key,
          render: () => {
            if (remote && ["market", "plugins", "connectors", "files", "hooks"].includes(key)) {
              return (
                <section className="doc library-page lib-market-page">
                  <div className="head-row">
                    <h1>{secTitle}</h1>
                    {key === "files" ? instructionsSwitch : null}
                  </div>
                  {key === "hooks" ? (
                    <p>{t("management.hooks", { host: host.getState().host?.name ?? "" })}</p>
                  ) : (
                    <DevicePanel section={key} />
                  )}
                </section>
              );
            }
            if (key === "connectors") {
              return (
                <section className="doc library-page lib-market-page">
                  <div className="head-row">
                    <div className="lib-head-title-group">
                      <h1>{secTitle}</h1>
                    </div>
                    <div className="acts">
                      <button type="button" className="btn sm" onClick={() => openMarket("mcp")}>
                        <Icon name="globe" cls="xs" />
                        <span>{t("library.section.market")}</span>
                      </button>
                    </div>
                  </div>
                  <ConnectorsPanel
                    scope={{ kind: "library", targetExecutors, nativeStatus: nativeSummary.full }}
                    onChanged={refreshNativeStatus}
                  />
                </section>
              );
            }
            if (key === "companions") {
              return <CompanionDirectoryPage />;
            }
            if (key === "market") {
              return (
                <MarketView
                  searchRequest={marketSearch}
                  nativeStatus={nativeSummary}
                  onAfterInstall={refreshNativeStatus}
                />
              );
            }
            if (key === "routing") {
              return (
                <CapabilityRoutingPage
                  title={t("library.section.suites")}
                  headerSwitch={suitesSwitch}
                  nativeStatus={nativeSummary}
                  onOpenNativeSync={openNativeSync}
                />
              );
            }
            if (key === "files") {
              return (
                <AgentFilesSection
                  title={t("library.section.instructions")}
                  headerSwitch={instructionsSwitch}
                  nativeStatus={nativeSummary}
                  onOpenNativeSync={openNativeSync}
                  onRefreshNative={refreshNativeStatus}
                />
              );
            }
            if (key === "command" || key === "rule" || key === "environment") {
              return (
                <NativeAssets
                  kind={key}
                  nativeStatus={nativeSummary}
                  onOpenSync={(conflict) => openNativeSync(conflict ? "conflicts" : "sync")}
                  refresh={refreshNativeStatus}
                />
              );
            }
            if (key === "plugins") {
              return (
                <PluginsSection
                  title={secTitle}
                  lead={secLead}
                  nativeStatus={nativeSummary}
                  onOpenNativeSync={openNativeSync}
                  onRefreshNative={refreshNativeStatus}
                />
              );
            }
            if (sec?.kind) {
              return (
                <ResourcePage
                  sectionDetail={sectionCounts[sec.id] ?? null}
                  unmanagedSummary={unmanagedSummary}
                  title={secTitle}
                  kind={sec.kind}
                  headerSwitch={
                    sec.id === "instructions" ? instructionsSwitch : sec.id === "suites" ? suitesSwitch : undefined
                  }
                  nativeStatus={nativeSummary}
                  onOpenNativeSync={openNativeSync}
                  onRefreshNative={refreshNativeStatus}
                  onOpenMarket={openMarket}
                />
              );
            }
            return null;
          },
        };
      }),
    [
      instructionsSwitch,
      remote,
      host,
      lead,
      libraryOrder,
      marketSearch,
      nativeSummary,
      openMarket,
      openNativeSync,
      refreshNativeStatus,
      sectionCounts,
      unmanagedSummary,
      suitesSwitch,
      t,
      targetExecutors,
      title,
    ],
  );

  if (!scope.isGlobal && !scope.workspace)
    return (
      <section className="doc library-page">
        <p role="alert">{t("library.agents.scopeMissing")}</p>
        <LibraryScopeButton scope={scope} />
      </section>
    );
  return (
    <>
      <span ref={bindScrollAnchor} aria-hidden="true" className="lib-scroll-anchor" />
      {tier === "mobile" ? <LibraryMobileToolbar counts={sectionCounts} /> : null}
      <KeepAlivePanels
        activeKey={activeLibraryKey}
        order={libraryOrder}
        maxMounted={libraryOrder.length}
        motion="vertical"
        className="lib-view-stage"
        scrollContainerRef={scrollContainerRef}
        resetScrollOnFirstVisit
        entries={libraryEntries}
      />
    </>
  );
}

export function LibraryCrumb() {
  const t = useT();
  const rawSectionId = useRawLibrarySectionId();
  const section = useLibrarySection();
  const subCrumbKey =
    rawSectionId === "files"
      ? ("library.section.short.files" as const)
      : rawSectionId === "routing"
        ? ("library.section.short.routing" as const)
        : null;
  return (
    <>
      <span>{t("rail.library")}</span>
      <span className="sep">/</span>
      {subCrumbKey ? (
        <>
          <span>{t(section.titleKey)}</span>
          <span className="sep">/</span>
          <span className="cur">{t(subCrumbKey)}</span>
        </>
      ) : (
        <span className="cur">{t(section.titleKey)}</span>
      )}
    </>
  );
}
