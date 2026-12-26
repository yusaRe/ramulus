// Destination contract: what a destination supplies to the shell.
import type { HostState, HostStore } from "@ramulus/client";
import type { MessageKey } from "@ramulus/i18n";
import type { ComponentType, ReactNode } from "react";
import type { IconName } from "../icons.tsx";
import type { DestId, UiState } from "../state/ui-store.ts";
import type { MenuItem } from "../ui/overlays.tsx";
import type { ShellApi } from "./api.ts";
import type { Seats } from "./context.ts";

export interface TabInfo {
  title: string;
  /** Optional compact context badge (e.g. branch/worktree label for cross-worktree tabs). */
  badge?: string | undefined;
  /** Optional rich hover tooltip (defaults to title). */
  tip?: string;
  icon?: IconName;
  mark?: ReactNode;
  unread?: boolean;
  /** Shows an unsaved-changes indicator on the tab. */
  dirty?: boolean;
  /** Optional tab-specific context menu items (shown before shared tab actions). */
  menu?: (api: ShellApi, paneId: string) => MenuItem[];
  /** A selected tab may double as the menu for its visible panel. */
  activeMenu?: { label?: ReactNode; open: (anchor: HTMLElement) => void };
  /** Optional double-click handler on the tab label (e.g. rename terminal). */
  onDoubleClick?: (api: ShellApi) => void;
}

export interface TabsDef {
  /** Tabs a fresh window group starts with. */
  seed: (host: HostState, ws: string | null) => string[];
  /** Tab a lone empty group shows (Workbench: a New Agent draft); null keeps the empty state. */
  fill?: (host: HostState, ws: string | null) => string | null;
  useInfo: (key: string) => TabInfo;
  Render: ComponentType<{ tabKey: string; paneId: string; hidden?: boolean }>;
  /** Tabs whose body lays out as a column (conversations, drafts, viewers, terminals). */
  bodyFlex?: (key: string) => boolean;
  newTabItems?: (api: ShellApi, paneId: string) => MenuItem[];
  /** Workspace a key belongs to; opening it switches the Workspace's window group. */
  wsOf?: (key: string, host: HostState, ui: UiState) => string | null;
  /**
   * Optional close guard for tabs with unsaved edits.
   * Return `true` synchronously when nothing needs confirmation, or a Promise resolving to whether to proceed.
   */
  beforeClose?: (api: ShellApi, keys: readonly string[]) => boolean | Promise<boolean>;
  /** Optional eager chunk + data prefetch invoked immediately on tab open / navigation intent. */
  prefetch?: (host: HostStore, key: string, priority?: "hover" | "commit") => void;
  /**
   * Optional continuity slot family: when `replaceKey(from, to)` swaps one tab in place with another key
   * sharing the same non-null family, Stage preserves the mounted TabPanelSlot across the swap so
   * press-and-hold controls, focus, and zero-flicker viewer state survive rapid sibling paging.
   */
  slotFamily?: (key: string) => string | null;
}

export interface RightDef {
  tabs: { id: string; icon: IconName; title: MessageKey; preload?: () => void }[];
  Render: ComponentType<{ tab: string; activeKey: string | null; seat: Seats["right"]; visible?: boolean }>;
  useCount?: (tab: string) => number;
}

export interface PaletteItem {
  /** Optional stable command identifier (e.g. `switch-agent`, `delegate-task`). */
  id?: string;
  group: MessageKey;
  label: string;
  sub?: string;
  /** Extra non-displayed keywords matched when filtering the palette. */
  searchText?: string;
  icon?: IconName;
  mark?: ReactNode;
  kbd?: string | undefined;
  /** Optional speculative prefetch triggered when the palette highlights or presses this item. */
  prefetch?: () => void;
  run: (beside?: boolean) => void;
}

export interface DestDef {
  id: DestId;
  label: MessageKey;
  /** Compact label for the fixed 54px destination rail when `label` exceeds the 46px item budget. */
  railLabel?: MessageKey;
  icon: IconName;
  /** Rail tooltip when it differs from the label. */
  tip?: MessageKey;
  tree?: "rails" | "folder";
  SidebarTop?: ComponentType;
  SidebarBody?: ComponentType;
  /** Full-destination page with no tab strip. */
  Single?: ComponentType;
  tabs?: TabsDef;
  right?: RightDef;
  Crumb: ComponentType<{ tabKey: string | null }>;
  TopActions?: ComponentType<{ tabKey: string | null }>;
  /** Destination-scoped control at the far edge of the title-bar row (search / new). */
  HeaderAction?: ComponentType;
  /** Optional eager preloader invoked on navigation hover/focus so lazy destination chunks open with zero jump. */
  preload?: () => void;
  useCommands?: () => PaletteItem[];
}
