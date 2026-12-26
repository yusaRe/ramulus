import { type ExecutorInfo, isGoalCommand, type SlashCommand } from "@ramulus/core";
import { useContext, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { useT } from "../i18n.tsx";
import { Icon, type IconName, Kbd } from "../icons.tsx";
import { ShellContext, useFormTier } from "../shell/context.ts";
import { triggerHaptic, useDeviceEnvironment } from "../shell/environment.ts";
import { MenuIcon, type Overlays } from "../ui/overlays.tsx";
import { LoadingDots } from "../ui/SurfacePending.tsx";
import { useSlashCommands } from "./use-slash-commands.ts";

export interface AttachMenuAction {
  id: string;
  label: string;
  /** Explanatory text for assistive technology. Only current values need a second line. */
  detail?: string;
  value?: string;
  icon: IconName;
  hasPopup?: "dialog" | "menu";
  kbd?: string | undefined;
  shortcutOnly?: boolean;
  disabled?: boolean | string;
  run: () => void;
}

export interface ComposerAttachMenuProps {
  attachments: readonly AttachMenuAction[];
  insert: readonly AttachMenuAction[];
  tools?: readonly AttachMenuAction[];
  goal?:
    | {
        workspaceId: string;
        exec: ExecutorInfo;
        agentId: string | undefined;
        select: (command: SlashCommand) => void;
      }
    | undefined;
  close: () => void;
}

// Read layout once on opening. The toolbar can hide a control in a narrow pane
// or scroll it out of sight on a phone, independently of the viewport tier.
export function composerControlVisible(anchor: HTMLElement, selector: string) {
  const bar = anchor.closest(".cbar");
  const button = bar?.querySelector<HTMLElement>(selector);
  if (!button) return false;
  const rect = button.getBoundingClientRect();
  if (!rect.width || !rect.height || getComputedStyle(button).visibility === "hidden") return false;
  const clip = button.closest(".l")?.getBoundingClientRect();
  return !clip || (rect.left >= clip.left && rect.right <= clip.right);
}

export function openComposerAttachMenu(
  overlays: Overlays,
  anchor: HTMLElement,
  props: Omit<ComposerAttachMenuProps, "close">,
) {
  return overlays.popover(anchor, (close) => <ComposerAttachMenu {...props} close={close} />, {
    side: "top",
    align: "start",
    cls: "attach-pop",
    role: "menu",
    focus: false,
    toggle: true,
  });
}

// Looking for an attachment should never start a command catalog probe.
function GoalRow({
  goal,
  choose,
}: {
  goal: NonNullable<ComposerAttachMenuProps["goal"]>;
  choose: (item: AttachMenuAction) => void;
}) {
  const t = useT();
  const { commands, loading, probeError, forceRefresh } = useSlashCommands(
    goal.workspaceId,
    goal.exec.id,
    goal.agentId,
    goal.exec,
    !goal.exec.capabilities.goals,
  );
  const command = commands.find(isGoalCommand);
  if (command) {
    return (
      <ActionRow
        item={{
          id: "goal",
          label: t("goal.title"),
          icon: "goal",
          detail: t("goal.purpose"),
          run: () => goal.select(command),
        }}
        choose={choose}
      />
    );
  }
  if (loading)
    return (
      <div className="att-note" role="status" aria-label={t("composer.trigger.syncing")}>
        <LoadingDots />
      </div>
    );
  if (!probeError) return null;
  return (
    <ActionRow
      item={{ id: "commands-retry", label: t("goal.retryCommands"), icon: "reload", run: forceRefresh }}
      choose={forceRefresh}
    />
  );
}

function ActionRow({ item, choose }: { item: AttachMenuAction; choose: (item: AttachMenuAction) => void }) {
  return (
    <button
      type="button"
      className="mi opt"
      role="menuitem"
      aria-label={item.label}
      aria-description={item.value ?? item.detail}
      aria-haspopup={item.hasPopup}
      disabled={Boolean(item.disabled)}
      aria-disabled={item.disabled ? true : undefined}
      data-attach-act={item.id}
      onClick={() => choose(item)}
    >
      <MenuIcon name={item.icon} />
      <span className="ot">
        <b>{item.label}</b>
        {item.value ? <small>{item.value}</small> : null}
      </span>
      {item.kbd ? <Kbd k={item.kbd} /> : null}
    </button>
  );
}

export function ComposerAttachMenu({ attachments, insert, tools = [], goal, close }: ComposerAttachMenuProps) {
  const shell = useContext(ShellContext);
  const t = useT();
  const isVirtualKb = useDeviceEnvironment().input.keyboardMode === "virtual";
  const isMobileTier = useFormTier() === "mobile";
  const rootRef = useRef<HTMLDivElement>(null);
  const [view, setView] = useState<"main" | "tools" | "back">("main");
  const inTools = view === "tools";
  const foldTools = tools.length > 1 || Boolean(goal);
  const sources = attachments.filter((item) => typeof item.disabled !== "string");
  const gateNotes = [
    ...new Set(attachments.flatMap((item) => (typeof item.disabled === "string" ? [item.disabled] : []))),
  ];
  const primary = insert.filter((item) => !item.shortcutOnly);
  const choose = (item: AttachMenuAction) => {
    triggerHaptic(shell?.platform, shell?.ui, "selection");
    close();
    item.run();
  };
  const changeView = (next: "tools" | "back") => {
    triggerHaptic(shell?.platform, shell?.ui, "selection");
    setView(next);
  };

  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    root.scrollTop = 0;
    if (isVirtualKb || isMobileTier) return;
    const target =
      view === "tools"
        ? root.querySelector<HTMLElement>(".mi:not(:disabled)")
        : view === "back"
          ? root.querySelector<HTMLElement>('[data-attach-act="tools"]')
          : root;
    (target ?? root).focus();
  }, [view, isVirtualKb, isMobileTier]);

  const onKey = useEffectEvent((e: KeyboardEvent) => {
    if (e.isComposing || e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return;
    const root = rootRef.current;
    if (!root || !(e.target instanceof Node) || !root.contains(e.target)) return;
    if (inTools && (e.key === "ArrowLeft" || e.key === "Backspace")) {
      e.preventDefault();
      changeView("back");
      return;
    }
    if (e.key === "ArrowRight" && e.target instanceof HTMLButtonElement && e.target.dataset.attachAct === "tools") {
      e.preventDefault();
      changeView("tools");
      return;
    }
    if (e.key === "Enter" || e.key === " ") {
      if (!(e.target instanceof HTMLButtonElement)) return;
      e.preventDefault();
      e.target.click();
      return;
    }
    if (e.key.length === 1) {
      // Keep @, # and / working even when their rows are not on the current level.
      const shortcut = [...insert, ...tools].find((item) => !item.disabled && item.kbd === e.key);
      if (!shortcut) return;
      e.preventDefault();
      choose(shortcut);
      return;
    }
    const rows = [...root.querySelectorAll<HTMLButtonElement>(".mi:not(:disabled)")];
    const current = document.activeElement instanceof HTMLButtonElement ? rows.indexOf(document.activeElement) : -1;
    const last = rows.length - 1;
    if (last < 0) return;
    let next: number;
    if (e.key === "Home") next = 0;
    else if (e.key === "End") next = last;
    else if (e.key === "ArrowDown") next = current === last ? 0 : current + 1;
    else if (e.key === "ArrowUp") next = current <= 0 ? last : current - 1;
    else return;
    e.preventDefault();
    rows[next]?.focus();
  });
  useEffect(() => {
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  const row = (item: AttachMenuAction) => <ActionRow key={item.id} item={item} choose={choose} />;
  return (
    <div ref={rootRef} className="att-view" tabIndex={-1}>
      <div key={view} className={`m-body${inTools ? " is-sub" : view === "back" ? " is-back" : ""}`}>
        {inTools ? (
          <>
            <div className="m-subhead">
              <button
                type="button"
                className="ibtn sm m-subhead-back"
                aria-label={t("browser.backMenu")}
                onClick={() => changeView("back")}
              >
                <Icon name="left" cls="sm" />
              </button>
              <span className="ell">{t("composer.attach.tools")}</span>
            </div>
            {tools.map(row)}
            {goal ? <GoalRow goal={goal} choose={choose} /> : null}
          </>
        ) : (
          <>
            {sources.map(row)}
            {gateNotes.map((note) => (
              <div key={note} className="att-note" role="note">
                <Icon name="info" cls="xs" />
                <span>{note}</span>
              </div>
            ))}
            {sources.length + gateNotes.length > 0 && (primary.length || tools.length || goal) ? (
              <hr className="msep" />
            ) : null}
            {primary.map(row)}
            {foldTools ? (
              <button
                type="button"
                role="menuitem"
                aria-haspopup="menu"
                className="mi opt"
                data-attach-act="tools"
                onClick={() => changeView("tools")}
              >
                <MenuIcon name="sliders" />
                <span className="ot">
                  <b>{t("composer.attach.tools")}</b>
                </span>
                <Icon name="chev" cls="sm mi-more" />
              </button>
            ) : (
              tools.map(row)
            )}
          </>
        )}
      </div>
    </div>
  );
}
