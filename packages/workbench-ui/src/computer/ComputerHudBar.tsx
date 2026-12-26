// Shared floating controls for desktop and tablet Computer sessions.

import type { HostSourceSummary } from "@ramulus/client";
import type {
  ComputerQualityPreset,
  ComputerSession,
  ComputerSessionState,
  ComputerTarget,
  ComputerTouchMode,
} from "@ramulus/core";
import { type ReactNode, type PointerEvent as RPointerEvent, useRef } from "react";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { entityCopyItems } from "../model/entity-copy.ts";
import type { ShellApi } from "../shell/api.ts";
import type { ComputerHudAnchor, ComputerLocalPrefs, ComputerScaleModePref } from "../state/ui-store.ts";
import type { MenuItem } from "../ui/overlays.tsx";
import { formatRouteLabel, formatRttMs } from "../workbench/HostChip.tsx";
import type { ComputerStreamTelemetry } from "./ComputerCanvas.tsx";
import { resolveRemoteOsKind } from "./host-helpers.ts";

const QUALITY_PRESETS: readonly ComputerQualityPreset[] = ["auto", "sharp", "smooth", "saver"];

export interface ComputerHudBarProps {
  api: ShellApi;
  surface: "destination" | "workbench";
  session: ComputerSession | null;
  sessionState: ComputerSessionState;
  stopUnresolved?: boolean;
  liveAction?: ReactNode;
  statusTone: "accent" | "run" | "att" | "err" | "muted";
  hostSource: HostSourceSummary | undefined;
  allSources: readonly HostSourceSummary[];
  hostTargets: readonly ComputerTarget[];
  canControl: boolean;
  takeOverDisabled?: boolean;
  hasControl: boolean;
  sharedControl?: boolean;
  remoteOs: string | null;
  transport: string;
  relayLite?: boolean;
  quality: ComputerQualityPreset;
  liveFps: number;
  effectiveRttMs: number | null;
  telemetry: ComputerStreamTelemetry | null;
  localPrefs: ComputerLocalPrefs;
  collapsed: boolean;
  handoff?: { busy: boolean; onHandBack(): void; collapsedControls: ReactNode } | undefined;
  immersive: boolean;
  pointerLocked: boolean;
  coPilotOpen: boolean;
  recording: boolean;
  annotating: boolean;
  busyControl: boolean;
  busyRecord: boolean;
  onCollapsedChange(next: boolean): void;
  onAnchorChange(anchor: ComputerHudAnchor): void;
  onToggleControlQuick(): void;
  onEmergencyStop(): void;
  onQualityChange(preset: ComputerQualityPreset): void;
  onScaleModeChange(mode: ComputerScaleModePref): void;
  onSwitchTarget(target: ComputerTarget): void;
  onOpenTargetWizard(): void;
  onSwitchHost?(hostKey: string): void;
  onForceIdr(): void;
  onReprobeRoute(): void;
  onSendSpecialKey(keys: string[]): void;
  onToggleShortcutsToRemote(): void;
  onToggleModifierMap(): void;
  onTogglePointerLock(): void;
  onLocateCursor(): void;
  onToggleClipboardSync(): void;
  onPullClipboard(): void;
  onPushClipboard(): void;
  onOpenAnnotate(): void;
  onToggleRecord(): void;
  onToggleCoPilot(): void;
  onToggleImmersive(): void;
  onOpenControlCenter?(): void;
  onToggleAutoHideHud(): void;
  curtainActive?: boolean;
  onToggleCurtain?: (() => void) | undefined;
  audioEnabled?: boolean;
  mediaActions?: { label: string; run: () => void }[];
  mediaLabel?: string | null;
  onToggleAudio?: (() => void) | undefined;
  attachedBrowserSessionId?: string | null;
  onAttachBrowser?: (() => void) | undefined;
  onOpenAttachedBrowser?: ((browserSessionId: string) => void) | undefined;
  onToggleAutoSyncClipboard?: (() => void) | undefined;
  onUploadFile?: (() => void) | undefined;
  onOpenAudit?: (() => void) | undefined;
  touchInput?: boolean;
  touchMode?: ComputerTouchMode;
  onCycleTouchMode?(): void;
  onOpenInDestination?(): void;
  onSplitInWorkbench?(): void;
  onBackToDeck?(): void;
}

function formatBitrate(bps: number | undefined): string | null {
  if (!bps || !Number.isFinite(bps) || bps <= 0) return null;
  if (bps >= 1_000_000) return `${(bps / 1_000_000).toFixed(1)} Mbps`;
  return `${Math.round(bps / 1000)} kbps`;
}

export function ComputerHudBar(p: ComputerHudBarProps) {
  const t = useT();
  const hudRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{ pointerId: number; startX: number; moved: boolean } | null>(null);

  const isRemote = Boolean(p.hostSource && !p.hostSource.local);
  const hostName = p.hostSource?.name ?? (isRemote ? t("computer.dest.remoteDevice") : t("computer.dest.thisDevice"));
  const targetLabel = p.session?.target.label ?? t("computer.target");
  const deviceLabel = isRemote ? `${hostName} · ${targetLabel}` : targetLabel;
  const showControl = p.sessionState !== "stopped" && p.session?.handoff?.status !== "waiting";
  const controlLabel = p.sharedControl
    ? t(p.hasControl ? "computer.liveBar.resumeControl" : "computer.liveBar.onlyMe")
    : t(p.hasControl ? "computer.mode.observe" : "computer.mode.takeOver");
  const controlDisabled = p.busyControl || !p.canControl || (!p.hasControl && p.takeOverDisabled);
  const stopLabel = t("computer.mode.emergencyStop");
  const immersiveLabel = t(p.immersive ? "computer.hud.immersiveExit" : "computer.hud.immersiveEnter");
  const rttLabel = p.collapsed ? formatRttMs(p.effectiveRttMs) : null;
  const fpsRounded = p.collapsed ? Math.round(p.liveFps) : 0;

  const onDragStart = (e: RPointerEvent<HTMLElement>) => {
    if (e.button !== 0) return;
    // Do NOT call setPointerCapture on pointerdown: capturing on a parent div retargets
    // pointerup away from child <button> elements in real Chromium and swallows clicks!
    // Pointer capture is engaged lazily inside onDragMove only once drag exceeds 8px.
    dragRef.current = { pointerId: e.pointerId, startX: e.clientX, moved: false };
  };

  const onDragMove = (e: RPointerEvent<HTMLElement>) => {
    const d = dragRef.current;
    if (!d || d.pointerId !== e.pointerId) return;
    const dx = e.clientX - d.startX;
    if (!d.moved && Math.abs(dx) > 8) {
      d.moved = true;
      try {
        e.currentTarget.setPointerCapture?.(e.pointerId);
      } catch {
        // Ignore synthetic events
      }
    }
    if (d.moved) {
      // Keep pointer updates off the React render path. Persist the anchor on release.
      hudRef.current?.style.setProperty("transform", `translate3d(${Math.max(-220, Math.min(220, dx))}px, 0, 0)`);
    }
  };

  const onDragEnd = (e: RPointerEvent<HTMLElement>, cancelled: boolean) => {
    const d = dragRef.current;
    if (!d || d.pointerId !== e.pointerId) return;
    dragRef.current = null;
    if (d.moved) {
      try {
        e.currentTarget.releasePointerCapture?.(e.pointerId);
      } catch {
        // Ignore
      }
    }
    if (!cancelled && d.moved) {
      const stage = e.currentTarget.closest(".comp-stage-frame");
      const rect = stage?.getBoundingClientRect();
      if (rect && rect.width > 0) {
        const relX = (e.clientX - rect.left) / rect.width;
        const nextAnchor: ComputerHudAnchor = relX < 0.33 ? "left" : relX > 0.67 ? "right" : "center";
        p.onAnchorChange(nextAnchor);
      }
    }
    hudRef.current?.style.removeProperty("transform");
  };

  const openDeviceDisplayMenu = (anchor: HTMLElement) => {
    const displays = p.hostTargets.filter((x) => x.kind === "display");
    const windows = p.hostTargets.filter((x) => x.kind === "window").slice(0, 8);
    const items: MenuItem[] = [];

    if (displays.length > 0) {
      items.push({ group: `${hostName} · ${t("computer.dest.displays")}` });
      for (const d of displays) {
        items.push({
          label: d.label,
          sub: `${Math.round(d.bounds.width)}×${Math.round(d.bounds.height)}`,
          icon: "monitor",
          checked: p.session?.targetId === d.id,
          run: () => p.onSwitchTarget(d),
        });
      }
    }

    if (p.session?.target.kind === "display" && p.canControl && p.onToggleCurtain) {
      items.push(
        { sep: true },
        {
          label: t(p.curtainActive ? "computer.curtain.disable" : "computer.curtain.enable"),
          icon: "shield",
          checked: Boolean(p.curtainActive),
          run: p.onToggleCurtain,
        },
      );
    }

    const attachedBrowserId = p.attachedBrowserSessionId;
    if (attachedBrowserId && p.onOpenAttachedBrowser) {
      items.push(
        { sep: true },
        {
          label: t("computer.browser.openAttached"),
          icon: "globe",
          run: () => p.onOpenAttachedBrowser?.(attachedBrowserId),
        },
      );
    } else if (p.canControl && p.onAttachBrowser) {
      items.push(
        { sep: true },
        {
          label: t("computer.browser.attach"),
          icon: "globe",
          run: p.onAttachBrowser,
        },
      );
    }

    if (windows.length > 0) {
      items.push({ group: t("computer.dest.windows") });
      for (const w of windows) {
        items.push({
          label: w.label,
          ...(w.appName ? { sub: w.appName } : {}),
          icon: "panels",
          checked: p.session?.targetId === w.id,
          run: () => p.onSwitchTarget(w),
        });
      }
    }

    items.push({
      label: t("computer.targetSwitch"),
      icon: "sliders",
      run: p.onOpenTargetWizard,
    });

    const otherHosts = p.allSources.filter((s) => s.key !== p.hostSource?.key && s.enabled);
    if (otherHosts.length > 0 && p.onSwitchHost) {
      items.push({ sep: true }, { group: t("computer.dest.myDevices") });
      for (const src of otherHosts) {
        const subParts = [
          src.path ? formatRouteLabel(t, src.path) : null,
          src.rttMs ? formatRttMs(src.rttMs) : null,
          src.connection !== "live" ? t(`conn.${src.connection}`) : null,
        ].filter(Boolean);
        items.push({
          label: src.name || src.key,
          ...(subParts.length ? { sub: subParts.join(" · ") } : {}),
          icon: src.local ? "home" : "server",
          disabled: src.connection !== "live",
          run: () => p.onSwitchHost?.(src.key),
        });
      }
    }

    if (p.onBackToDeck) {
      items.push({ sep: true }, { label: t("computer.dest.backToDeck"), icon: "deck", run: p.onBackToDeck });
    }

    p.api.overlays.menu(anchor, items, { align: "start" });
  };

  const scaleMenuItems = (): MenuItem[] => [
    {
      label: t("computer.scale.fit"),
      checked: p.localPrefs.scaleMode === "fit",
      run: () => p.onScaleModeChange("fit"),
    },
    {
      label: t("computer.scale.fill"),
      checked: p.localPrefs.scaleMode === "fill",
      run: () => p.onScaleModeChange("fill"),
    },
    {
      label: t("computer.scale.actual"),
      checked: p.localPrefs.scaleMode === "actual",
      run: () => p.onScaleModeChange("actual"),
    },
  ];

  const networkMenuItems = () => {
    const routeLabel = p.hostSource?.path
      ? formatRouteLabel(t, p.hostSource.path)
      : p.transport === "local_ws"
        ? t("computer.route.local")
        : p.transport === "webrtc"
          ? t("computer.route.direct")
          : p.transport === "relay_abr"
            ? t("host.path.relay")
            : null;
    const fps = Math.round(p.liveFps);
    const decodeTag =
      p.telemetry?.decoderMode === "hardware"
        ? t("computer.network.hwDecode")
        : p.telemetry?.decoderMode === "software"
          ? t("computer.network.swDecode")
          : null;
    const statLine = [
      routeLabel,
      p.mediaLabel,
      p.relayLite ? t("computer.relayLiteBadge") : null,
      decodeTag,
      formatRttMs(p.effectiveRttMs),
      fps > 0 ? t("computer.fps", { fps }) : null,
      formatBitrate(p.telemetry?.bitrateBps),
      p.telemetry && p.telemetry.droppedFrames > 0
        ? `${t("computer.network.dropped")} ${p.telemetry.droppedFrames}`
        : null,
    ]
      .filter(Boolean)
      .join(" · ");

    const items: MenuItem[] = [
      ...(statLine ? [{ group: statLine }] : []),
      ...(p.mediaActions ?? []),
      ...QUALITY_PRESETS.map((preset) => ({
        label: t(`computer.quality.${preset}`),
        checked: p.quality === preset,
        run: () => p.onQualityChange(preset),
      })),
      { sep: true },
      {
        label: t("computer.network.forceIdr"),
        icon: "reload",
        run: p.onForceIdr,
      },
      ...(isRemote
        ? [
            {
              label: t("computer.network.reprobe"),
              icon: "bolt" as const,
              run: p.onReprobeRoute,
            },
          ]
        : []),
    ];

    return items;
  };

  const keyboardMenuItems = () => {
    const remoteOsKind = resolveRemoteOsKind(p.remoteOs);
    const isWin = remoteOsKind === "windows";
    const isLinux = remoteOsKind === "linux";
    const items: MenuItem[] = [
      {
        label: t("computer.shortcutsToRemote"),
        checked: p.localPrefs.shortcutsToRemote,
        run: p.onToggleShortcutsToRemote,
      },
      {
        label: t("computer.keys.smartMap"),
        checked: p.localPrefs.modifierMap === "smart",
        run: p.onToggleModifierMap,
      },
      {
        label: t("computer.keys.pointerLock"),
        sub: "Esc",
        checked: p.pointerLocked,
        run: p.onTogglePointerLock,
      },
      {
        label: t("computer.hud.autoHide"),
        checked: p.localPrefs.autoHideHud,
        run: p.onToggleAutoHideHud,
      },
      { sep: true },
      { group: t("computer.keys.sendSpecial") },
      {
        label: t("computer.keys.spotlight"),
        sub: isWin || isLinux ? "Win / Super" : "⌘Space",
        disabled: !p.canControl,
        run: () => p.onSendSpecialKey(isWin || isLinux ? ["Meta"] : ["Meta", " "]),
      },
      {
        label: t("computer.keys.appSwitcher"),
        sub: isWin || isLinux ? "Alt+Tab" : "⌘Tab",
        disabled: !p.canControl,
        run: () => p.onSendSpecialKey(isWin || isLinux ? ["Alt", "Tab"] : ["Meta", "Tab"]),
      },
      {
        label: t("computer.keys.switchInput"),
        sub: isWin ? "Win+Space" : "⌃Space",
        disabled: !p.canControl,
        run: () => p.onSendSpecialKey(isWin ? ["Meta", " "] : ["Control", " "]),
      },
      {
        label: t("computer.keys.lockScreen"),
        sub: isWin ? "Win+L" : "⌃⌘Q",
        disabled: !p.canControl,
        run: () => p.onSendSpecialKey(isWin ? ["Meta", "l"] : ["Control", "Meta", "q"]),
      },
      ...(isWin
        ? [
            {
              label: t("computer.keys.ctrlAltDel"),
              disabled: !p.canControl,
              run: () => p.onSendSpecialKey(["Control", "Alt", "Delete"]),
            },
          ]
        : []),
    ];

    return items;
  };

  const clipboardMenuItems = () => {
    const items: MenuItem[] = [
      {
        label: t("computer.clipboardSync"),
        checked: p.localPrefs.clipboardSync,
        run: p.onToggleClipboardSync,
      },
      ...(p.onToggleAutoSyncClipboard
        ? [
            {
              label: t("computer.clip.autoSyncFocus"),
              checked: p.localPrefs.autoSyncClipboard,
              run: p.onToggleAutoSyncClipboard,
            },
          ]
        : []),
      { sep: true },
      {
        label: t("computer.clip.pull"),
        icon: "download",
        disabled: !p.canControl,
        run: p.onPullClipboard,
      },
      {
        label: t("computer.clip.push"),
        icon: "copy",
        disabled: !p.canControl,
        run: p.onPushClipboard,
      },
      ...(p.onUploadFile
        ? [
            { sep: true as const },
            {
              label: t("computer.files.upload"),
              icon: "importData" as const,
              disabled: !p.canControl,
              run: p.onUploadFile,
            },
          ]
        : []),
      ...(p.onOpenAudit
        ? [
            { sep: true as const },
            {
              label: t("computer.audit.title"),
              icon: "history" as const,
              run: p.onOpenAudit,
            },
          ]
        : []),
    ];
    return items;
  };

  const openControlsMenu = (anchor: HTMLElement) => {
    const items: MenuItem[] = [
      { label: t("computer.scale.title"), icon: "monitor", submenu: scaleMenuItems },
      { label: t("computer.network.title"), icon: "sliders", submenu: networkMenuItems },
      { label: t("computer.keys.title"), icon: "keyboard", submenu: keyboardMenuItems },
      { label: t("computer.clip.title"), icon: "copy", submenu: clipboardMenuItems },
      { sep: true },
      ...(p.session
        ? [...entityCopyItems(p.api, { kind: "computer", sessionId: p.session.id }), { sep: true as const }]
        : []),
      { label: t("computer.annotate"), icon: "pen", checked: p.annotating, run: p.onOpenAnnotate },
      {
        label: t(p.recording ? "computer.recordStop" : "computer.recordStart"),
        icon: p.recording ? "stop" : "film",
        disabled: p.busyRecord || !p.canControl,
        run: p.onToggleRecord,
      },
      { label: t("computer.copilot.title"), icon: "sparkles", checked: p.coPilotOpen, run: p.onToggleCoPilot },
    ];
    if (p.hasControl) items.push({ label: t("computer.gesture.locateCursor"), icon: "target", run: p.onLocateCursor });
    if (p.onToggleAudio) {
      items.push({
        label: t(p.audioEnabled ? "computer.audio.mute" : "computer.audio.unmute"),
        icon: p.audioEnabled ? "volume" : "mute",
        run: p.onToggleAudio,
      });
    }
    if (p.touchMode && p.touchInput && p.onCycleTouchMode) {
      items.push({
        label: t(`computer.gesture.mode.${p.touchMode}`),
        icon: "cursor",
        run: p.onCycleTouchMode,
      });
    }
    if (p.surface === "workbench" && p.onOpenInDestination) {
      items.push({ label: t("computer.dest.expandInTab"), icon: "externalLink", run: p.onOpenInDestination });
    } else if (p.surface === "destination" && p.onSplitInWorkbench) {
      items.push({ label: t("computer.dest.openInWorkbench"), icon: "splitR", run: p.onSplitInWorkbench });
    }
    p.api.overlays.menu(anchor, items, { align: "end" });
  };

  return (
    <div
      ref={hudRef}
      className="comp-hud-top"
      data-collapsed={p.collapsed ? "true" : "false"}
      data-anchor={p.localPrefs.hudAnchor}
      data-immersive={p.immersive ? "true" : "false"}
    >
      {/* Expanded L1 Control Capsule */}
      <div
        className="comp-l1-bar"
        role="toolbar"
        aria-label={t("computer.title")}
        aria-hidden={p.collapsed}
        inert={p.collapsed ? true : undefined}
      >
        {/* Horizontal drag grip so users can slide HUD left/center/right away from remote macOS menus */}
        <span
          className="comp-hud-grip"
          data-tip={t("computer.hud.dragHoriz")}
          aria-hidden="true"
          onPointerDown={onDragStart}
          onPointerMove={onDragMove}
          onPointerUp={(e) => onDragEnd(e, false)}
          onPointerCancel={(e) => onDragEnd(e, true)}
          onLostPointerCapture={(e) => onDragEnd(e, true)}
        >
          <Icon name="grip" cls="xs" />
        </span>

        {/* Unified Device & Display Switcher Pill */}
        <button
          type="button"
          className="pill comp-l1-pill comp-l1-device"
          aria-haspopup="menu"
          aria-label={deviceLabel}
          data-tip={deviceLabel}
          onClick={(e) => openDeviceDisplayMenu(e.currentTarget)}
        >
          <Icon name={isRemote ? "server" : "monitor"} cls="xs" />
          <span className="ell comp-l1-target-label">{deviceLabel}</span>
          <Icon name="down" cls="xs" />
        </button>

        {p.liveAction}
        {showControl ? (
          <button
            type="button"
            className={`pill comp-l1-pill comp-l1-control${p.hasControl ? " is-observe" : ""}`}
            disabled={controlDisabled}
            aria-busy={p.busyControl || undefined}
            onClick={p.onToggleControlQuick}
          >
            {p.busyControl ? <span className="spin" /> : null}
            {controlLabel}
          </button>
        ) : null}

        <button
          type="button"
          className="pill comp-l1-pill comp-l1-stop"
          aria-label={stopLabel}
          data-tip={t("computer.stopShortcut")}
          disabled={!p.canControl || p.sessionState === "stopped"}
          onClick={p.onEmergencyStop}
        >
          <Icon name="stop" cls="xs" />
          <span>{stopLabel}</span>
        </button>

        {p.handoff ? (
          <button
            type="button"
            className="comp-handoff-action"
            aria-label={t("computer.card.handBack")}
            data-tip={t("computer.card.handBack")}
            aria-busy={p.handoff.busy || undefined}
            disabled={p.handoff.busy || !p.canControl}
            onClick={p.handoff.onHandBack}
          >
            {p.handoff.busy ? <span className="spin" /> : <Icon name="reply" cls="xs" />}
          </button>
        ) : null}

        {p.recording ? (
          <button
            type="button"
            className="ibtn sm comp-l1-recording"
            disabled={p.busyRecord || !p.canControl}
            aria-busy={p.busyRecord || undefined}
            aria-label={t("computer.recordStop")}
            data-tip={t("computer.recordStop")}
            onClick={p.onToggleRecord}
          >
            {p.busyRecord ? <span className="spin" /> : <span className="comp-rec-pulse" aria-hidden="true" />}
          </button>
        ) : null}

        {p.surface === "workbench" || p.immersive ? (
          <button
            type="button"
            className={`ibtn sm${p.immersive ? " is-on" : ""}`}
            data-tip={immersiveLabel}
            aria-label={immersiveLabel}
            onClick={p.onToggleImmersive}
          >
            <Icon name={p.immersive ? "fullscreenExit" : "fullscreen"} cls="xs" />
          </button>
        ) : null}

        {p.onOpenControlCenter ? (
          <button
            type="button"
            className="ibtn sm"
            aria-haspopup="dialog"
            aria-label={t("computer.hud.moreControls")}
            data-tip={t("computer.hud.moreControls")}
            onClick={p.onOpenControlCenter}
          >
            <Icon name="sliders" cls="sm" />
          </button>
        ) : null}
        <button
          type="button"
          className="ibtn sm comp-l1-more"
          aria-haspopup="menu"
          aria-label={t(p.onOpenControlCenter ? "common.more" : "computer.hud.moreControls")}
          data-tip={t(p.onOpenControlCenter ? "common.more" : "computer.hud.moreControls")}
          onClick={(e) => openControlsMenu(e.currentTarget)}
        >
          <Icon name="more" cls="sm" />
        </button>

        {p.hasControl ? (
          <button
            type="button"
            className={`ibtn sm comp-l1-pointer${p.pointerLocked ? " is-on" : ""}`}
            aria-label={t("computer.keys.pointerLock")}
            aria-pressed={p.pointerLocked}
            data-tip={t("computer.keys.pointerLock")}
            onClick={p.onTogglePointerLock}
          >
            <Icon name="cursor" cls="xs" />
          </button>
        ) : null}

        <button
          type="button"
          className="ibtn sm comp-hud-collapse-btn"
          data-tip={t("computer.hud.collapse")}
          aria-label={t("computer.hud.collapse")}
          onClick={() => p.onCollapsedChange(true)}
        >
          <Icon name="up" cls="xs" />
        </button>
      </div>

      {/* Collapsed / Auto-Tucked Whisper Pill (draggable left/center/right) */}
      {p.handoff ? (
        p.handoff.collapsedControls
      ) : (
        <div
          className="comp-hud-notch"
          aria-hidden={!p.collapsed}
          inert={!p.collapsed ? true : undefined}
          onPointerDown={onDragStart}
          onPointerMove={onDragMove}
          onPointerUp={(e) => onDragEnd(e, false)}
          onPointerCancel={(e) => onDragEnd(e, true)}
          onLostPointerCapture={(e) => onDragEnd(e, true)}
        >
          {showControl ? (
            <>
              <button
                type="button"
                className="comp-hud-notch-status"
                aria-label={controlLabel}
                disabled={controlDisabled}
                onClick={p.onToggleControlQuick}
                data-tip={controlLabel}
              >
                <span className={`comp-status-dot is-${p.statusTone}`} aria-hidden="true" />
                <span>
                  {isRemote
                    ? hostName
                    : p.stopUnresolved
                      ? t("computer.inputPaused")
                      : t(`computer.state.${p.sessionState}`)}
                </span>
                {p.recording ? <span className="comp-rec-pulse" aria-hidden="true" /> : null}
              </button>
              <span className="comp-hud-notch-sep" aria-hidden="true" />
            </>
          ) : null}
          <button
            type="button"
            className="comp-hud-notch-expand"
            aria-label={t("computer.hud.expand")}
            data-tip={t("computer.hud.expand")}
            onClick={() => p.onCollapsedChange(false)}
          >
            <span className="ell">{targetLabel}</span>
            {!showControl && p.recording ? <span className="comp-rec-pulse" aria-hidden="true" /> : null}
            {rttLabel ? <span className="comp-notch-metric num">{rttLabel}</span> : null}
            {fpsRounded > 0 ? <span className="comp-notch-metric num">{fpsRounded}fps</span> : null}
            <Icon name="down" cls="xs" />
          </button>
          {p.hasControl ? (
            <button
              type="button"
              className="comp-hud-notch-exit comp-hud-stop"
              aria-label={stopLabel}
              data-tip={t("computer.stopShortcut")}
              disabled={!p.canControl || p.sessionState === "stopped"}
              onClick={p.onEmergencyStop}
            >
              <Icon name="stop" cls="xs" />
            </button>
          ) : null}
          {p.hasControl ? (
            <button
              type="button"
              className="comp-hud-notch-exit"
              aria-label={t("computer.gesture.locateCursor")}
              data-tip={t("computer.gesture.locateCursor")}
              onClick={p.onLocateCursor}
            >
              <Icon name="target" cls="xs" />
            </button>
          ) : null}
          {p.immersive ? (
            <>
              <span className="comp-hud-notch-sep" aria-hidden="true" />
              <button
                type="button"
                className="comp-hud-notch-exit"
                aria-label={t("computer.hud.immersiveExit")}
                data-tip={t("computer.hud.immersiveExit")}
                onClick={p.onToggleImmersive}
              >
                <Icon name="fullscreenExit" cls="xs" />
              </button>
            </>
          ) : null}
        </div>
      )}
    </div>
  );
}
