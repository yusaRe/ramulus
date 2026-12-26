import type { Agent, Workspace } from "@ramulus/core";
import { joinLocalizedClauses } from "@ramulus/i18n/runtime";
import { type DragEvent, memo, type RefObject, useLayoutEffect, useRef } from "react";
import { useLocale, useT } from "../i18n.tsx";
import { AgentMark, Icon } from "../icons.tsx";
import { formatWorkspacePath } from "../model/tree.ts";
import { useShell } from "../shell/context.ts";
import type { Rail } from "../shell/rails.ts";
import { TreeRow } from "../shell/TreeRow.tsx";
import { paneOfKey } from "../state/layout.ts";
import { WorkspaceAvatar } from "../ui/EntityAvatar.tsx";
import type { HoverCardTriggerProps } from "../ui/HoverCard.tsx";
import type { MenuItem } from "../ui/overlays.tsx";
import { switchWorkspace, workspaceMenuItems } from "./actions.tsx";
import { agentKey } from "./keys.ts";
import type { useAgentLabel } from "./labels.ts";
import { formatWorktreeCreator } from "./model/agent-ownership.ts";
import { type SidebarPreview, useSidebarPreview } from "./SidebarPreviewRow.tsx";

interface WorkspaceCommands {
  toggle: () => void;
  remove: () => void;
  move: (dir: "up" | "down") => void;
  startDrag: (event: DragEvent<HTMLDivElement>) => void;
}

interface WorkspaceRowProps {
  ws: Workspace;
  name: string;
  projectName: string;
  remote: boolean;
  hostName: string | null;
  depth: number;
  rails: Rail[];
  expanded: boolean;
  expandable: boolean;
  current: boolean;
  branchActive: boolean;
  total: number;
  attention: boolean;
  creator: Agent | null | undefined;
  linked: boolean;
  label: ReturnType<typeof useAgentLabel>;
  newAgentKbd: string | undefined;
  removing: boolean;
  removeDisabled: boolean;
  canReorderWs: boolean;
  canWsUp: boolean;
  canWsDown: boolean;
  clearDrag: () => void;
  withTouchReorder: (items: MenuItem[], up: (() => void) | null, down: (() => void) | null) => MenuItem[];
}

// Keep the open preview live even when changes to its counts do not affect
// the row. Reorder commands must always use the latest committed family.
export function SidebarWorkspaceRow({
  preview,
  commands,
  rails,
  ...props
}: WorkspaceRowProps & { preview: () => SidebarPreview; commands: WorkspaceCommands }) {
  const triggers = useSidebarPreview(`w:${props.ws.id}`, props.name, preview);
  const committed = useRef(commands);
  const lastRails = useRef(rails);
  const previous = lastRails.current;
  const guides =
    previous.length === rails.length &&
    rails.every(
      (rail, i) => rail.g === previous[i]?.g && rail.cls === previous[i]?.cls && rail.path === previous[i]?.path,
    )
      ? previous
      : rails;
  useLayoutEffect(() => {
    committed.current = commands;
    lastRails.current = guides;
  });
  return <WorkspaceRowView {...props} {...triggers} commands={committed} rails={guides} />;
}

const WorkspaceRowView = memo(function WorkspaceRowView({
  name,
  ws,
  projectName,
  remote,
  hostName,
  depth,
  rails,
  expanded,
  expandable,
  current,
  branchActive,
  total,
  attention,
  creator,
  linked,
  label,
  newAgentKbd,
  removing,
  removeDisabled,
  canReorderWs,
  canWsUp,
  canWsDown,
  clearDrag,
  withTouchReorder,
  commands,
  onPointerEnter,
  onPointerLeave,
  onPointerDown,
}: WorkspaceRowProps & HoverCardTriggerProps & { commands: RefObject<WorkspaceCommands> }) {
  const api = useShell();
  const t = useT();
  const locale = useLocale();
  const isFamilyChild = depth > 0;
  const moveWorkspace = (dir: "up" | "down") => commands.current.move(dir);
  const creatorTip = creator
    ? `${linked ? t("wt.owner.linked", { name: creator.title }) : formatWorktreeCreator(creator, t)} · ${t("orch.openAgent")}`
    : undefined;
  const creatorShortcut = creator ? (
    <button
      type="button"
      className={creator.archived ? "ws-wt-owner-dot is-archived" : "ws-wt-owner-dot"}
      aria-label={creatorTip}
      data-tip={creatorTip}
      onClick={(e) => {
        e.stopPropagation();
        const key = agentKey(creator.id);
        const pane = paneOfKey(api.group(), key);
        api.openTab(key, { dest: "workbench", ...(pane ? { paneId: pane.id } : {}) });
      }}
    >
      <AgentMark agent={creator} label={label.mark(creator)} stateLabel={label.state(creator)} />
    </button>
  ) : null;

  return (
    <TreeRow
      d={1 + depth}
      rails={rails}
      title={name}
      node={`w:${ws.id}`}
      cls={`ws${ws.unavailable ? " unav" : ""}${isFamilyChild ? " is-wt-child" : ""}`}
      expandable={expandable}
      chevron={expandable}
      current={current}
      branchActive={branchActive}
      {...(expandable
        ? { open: expanded, onToggle: () => commands.current.toggle() }
        : { onOpen: () => switchWorkspace(api, ws.id) })}
      draggable={canReorderWs}
      onDragStart={canReorderWs ? (event) => commands.current.startDrag(event) : undefined}
      onDragEnd={clearDrag}
      onMove={canReorderWs ? moveWorkspace : undefined}
      aria={joinLocalizedClauses([name, projectName, hostName], locale)}
      onPointerEnter={(event) => {
        if (!(event.target as Element).closest("button, .hov")) onPointerEnter(event);
      }}
      onPointerLeave={onPointerLeave}
      onPointerDown={onPointerDown}
      signals={creatorShortcut}
      meta={total ? String(total) : ""}
      metaCls={attention ? "ws-count is-att" : "ws-count"}
      onContextMenu={(e) => {
        e.preventDefault();
        api.overlays.menu(e.currentTarget, workspaceMenuItems(api, ws), {
          point: { x: e.clientX, y: e.clientY },
        });
      }}
      onLongPress={({ x, y }, anchor) => {
        api.overlays.menu(
          anchor,
          withTouchReorder(
            workspaceMenuItems(api, ws),
            canWsUp ? () => moveWorkspace("up") : null,
            canWsDown ? () => moveWorkspace("down") : null,
          ),
          { point: { x, y } },
        );
      }}
      two={
        <span className="ws-two">
          <span className="l1">
            <span
              className={`wim${ws.role === "home" ? " is-home" : ws.role === "companion" ? " is-companion" : remote ? " is-remote" : ""}`}
              aria-hidden="true"
            >
              <WorkspaceAvatar workspace={ws} size="sm" />
            </span>
            <span className="n">{name}</span>
            {ws.primary && name !== t("ws.primary") ? <span className="tag">{t("ws.primary")}</span> : null}
            {!ws.worktree && ws.git?.repoSubpath ? <span className="tag mono">{ws.git.repoSubpath}</span> : null}
            {ws.role === "companion" ? <span className="tag">{t("ws.companionSpace")}</span> : null}
          </span>
          <span className="l2">
            {hostName ? (
              <span className="ws-host" title={hostName}>
                {hostName}
              </span>
            ) : ws.branch && (!ws.worktree || name !== ws.branch) ? (
              <span className="ws-br">
                <Icon name="branch" />
                <span className="br">{ws.branch}</span>
              </span>
            ) : !ws.worktree ? (
              <span className="br">{formatWorkspacePath(ws.path)}</span>
            ) : null}
          </span>
        </span>
      }
      hov={
        <>
          <button
            type="button"
            className="ibtn"
            data-tip={t("ws.newAgentIn", { name })}
            data-kbd={newAgentKbd}
            aria-label={t("wb.newAgent")}
            onClick={() => api.actions.newAgent(ws.id)}
          >
            <Icon name="plus" />
          </button>
          {ws.worktree && !ws.primary ? (
            <button
              type="button"
              className="ibtn danger"
              data-tip={t("wt.remove.oneClick")}
              aria-label={t("wt.remove.oneClick")}
              disabled={removeDisabled || removing}
              onClick={() => commands.current.remove()}
            >
              {removing ? <span className="spin" /> : <Icon name="trash" />}
            </button>
          ) : null}
          <button
            type="button"
            className="ibtn"
            aria-label={t("ws.actions")}
            aria-haspopup="menu"
            onClick={(e) => api.overlays.menu(e.currentTarget, workspaceMenuItems(api, ws), { align: "end" })}
          >
            <Icon name="more" />
          </button>
        </>
      }
    />
  );
});
