// Companion conversation stream (Ramulbot `MessageList` craft in Ramulus's design language):
// - Centered day dividers (`今天`, `昨天`, short dates)
// - Same-sender bubble grouping with softened inner corners
// - Airy borderless Companion bubbles & solid accent User bubbles (no boxed enterprise cards!)
// - Standalone Ramulbot-style artifact cards, compact choice pills, capped ref chips (+N expand)
// - Hover-revealed (tap-revealed on touch) timestamps & turn-trace links
// - Warm vertically centered empty state with interactive Companion avatar

import { type CompanionOutboxItem, cacheScopeKey } from "@ramulus/client";
import { isCompanionProgressUpdate, resolveCompanionPalette } from "@ramulus/companion";
import {
  type CompanionArtifact,
  type CompanionDelegation,
  type CompanionMessageRef,
  type CompanionPendingPermission,
  type CompanionPublicMessage,
  type CompanionStreamPhase,
  type CompanionSummary,
  type CompanionTurn,
  type CompanionWorkerSession,
  companionFsWorkspaceId,
  isSafeRamulusHref,
  shortenIdentifier,
  unscopeIdentifier,
} from "@ramulus/core";
import {
  defaultRangeExtractor,
  elementScroll,
  observeElementOffset,
  useVirtualizer,
  type VirtualItem,
} from "@tanstack/react-virtual";
import {
  type CSSProperties,
  memo,
  type PointerEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useLocale, useT } from "../i18n.tsx";
import { Icon, type IconName } from "../icons.tsx";
import { Markdown } from "../markdown.tsx";
import type { MarkdownMedia } from "../markdown-media.ts";
import { fileRevealItems, resolveLocalWorkspaceFilePath } from "../model/file-reveal.ts";
import { openRamulusUri } from "../model/ramulus-navigation.ts";
import { useWindowForeground } from "../model/window-foreground.ts";
import type { SaveClientFileMode } from "../platform.ts";
import { useCssZoom, useShell, useTabHidden } from "../shell/context.ts";
import { markThreadScrollWrite } from "../shell/dock-thread.ts";
import { isTouchContextMenu, triggerHaptic } from "../shell/environment.ts";
import { isComposerMorphing, isKeyboardAnimating, subscribeKeyboardAnimating } from "../shell/keyboard-anim-state.ts";
import { canAnimateStage } from "../shell/stage-motion.ts";
import { useOptionalUi } from "../state/ui-store.ts";
import { ActivityLabel } from "../ui/ActivityLabel.tsx";
import { ComposioConnectCards } from "../ui/ComposioConnectCard.tsx";
import { Disclosure } from "../ui/Disclosure.tsx";
import { motionTime } from "../ui/gesture-motion.ts";
import type { MenuItem } from "../ui/overlays.tsx";
import { LoadingDots } from "../ui/SurfacePending.tsx";
import { useDelayedPending } from "../ui/use-delayed-pending.ts";
import { observeReadingOffset } from "../ui/virtual-scroll.ts";
import { writeClipboardText } from "../workbench/actions.tsx";
import { JumpToLatest } from "../workbench/JumpToLatest.tsx";
import { openWebLink } from "../workbench/model/web-links.ts";
import { RevealFileButton } from "../workbench/rich/FileActions.tsx";
import { type LightboxImageItem, useImageLightbox } from "../workbench/rich/ImageLightbox.tsx";
import {
  canCopyFileNatively,
  canSaveAsNatively,
  copyMediaFile,
  copyMediaFileText,
  copyMediaImage,
  isSvgMedia,
  isTextLikeAttachment,
  resolveDownloadFilename,
  saveMediaFile,
} from "../workbench/rich/media-actions.ts";
import { mediaUrlPool } from "../workbench/rich/media-pool.ts";
import { stripMarkdownForSpeech } from "../workbench/rich-copy.ts";
import {
  attachQuoteToTarget,
  buildQuoteSnippetMaterial,
  ThreadSelectionBar,
  type ThreadSelectionQuote,
} from "../workbench/ThreadSelectionBar.tsx";
import { observeThreadTouch } from "../workbench/thread-touch.ts";
import { hasRichUserMarkdown, UserMessageContent } from "../workbench/UserMessageContent.tsx";
import { useMessageTap } from "../workbench/use-message-tap.ts";
import { useNow } from "../workbench/use-now.ts";
import { prefersReducedMotion } from "../workbench/use-smooth-stream.ts";
import {
  CompanionArtifactPreviewModal,
  classifyCompanionArtifactPreview,
  companionArtifactIcon,
} from "./CompanionArtifactPreviewModal.tsx";
import { CompanionAvatar } from "./CompanionAvatar.tsx";
import { CompanionDelegationCard } from "./CompanionDelegationCard.tsx";
import { InlinePreview, inlineKind, MediaPending, mediaTarget, useInlineMedia } from "./CompanionInlineMedia.tsx";
import { useCompanionStatus } from "./CompanionList.tsx";
import { CompanionPatBubble } from "./CompanionPatBubble.tsx";
import { CompanionPermissionCard } from "./CompanionPermissionCard.tsx";
import { CompanionWorkerCard } from "./CompanionWorkerCard.tsx";
import {
  type CompanionSavedScrollAnchor,
  loadCompanionSavedScrollAnchor,
  saveCompanionScrollAnchor,
  useCompanionBackdrop,
} from "./companion-backdrop.ts";
import { resolveCompanionBubbleTone } from "./companion-bubble-tone.ts";
import { buildCompanionFailureView, extractRawErrorFromNotice } from "./companion-failure.ts";
import { useLiveCompanionPose } from "./companion-motion.ts";
import { buildQuoteExcerpt, type CompanionReplyQuote, parseQuotedMessage } from "./companion-reply-quote.ts";
import { createTailMotion } from "./companion-tail-motion.ts";
import { companionOpening, companionReplyKey } from "./companion-transcript.ts";
import { formatShortDuration, turnActionKey } from "./display-status.ts";
import { openCompanionMessageRef } from "./open-ref.ts";
import {
  draftImageRatios,
  useCompanionActions,
  useCompanionArtifactUrl,
  useCompanionDelegations,
  useCompanionSlice,
  type useCompanionVoice,
  useCompanionWorkers,
  usePatReaction,
} from "./use-companion.ts";

// Bounded row-height cache keyed by (hostId, companionId, viewportBucket, rowKey)
const ROW_HEIGHT_CACHE = new Map<string, number>();
const MAX_HEIGHT_CACHE_ENTRIES = 2400;
const VISIBLE_REF_LIMIT = 3;
const GENUI_MARKER_RE = /(?:^|\n)[ \t]*(?:::genui\{|(?:`{3,}|~{3,})[ \t]*genui\b)/i;
const EMPTY_LINKED_DELEGATIONS: readonly CompanionDelegation[] = [];
const EMPTY_MESSAGE_BY_ID = new Map<string, CompanionPublicMessage>();

function messageHasDelegationRef(message: CompanionPublicMessage): boolean {
  return message.refs.some((ref) => ref.kind === "delegation");
}

type CompanionMessageSettlementKeys = {
  commandIds: Set<string>;
  messageIds: Set<string>;
  answeredMessageIds: Set<string>;
};

interface VisibleOutboxCache {
  messages: readonly CompanionPublicMessage[];
  outbox: readonly CompanionOutboxItem[];
  keys: CompanionMessageSettlementKeys;
  value: readonly CompanionOutboxItem[];
}

function addMessageSettlementKeys(keys: CompanionMessageSettlementKeys, message: CompanionPublicMessage): void {
  if (message.clientCommandId) keys.commandIds.add(message.clientCommandId);
  keys.messageIds.add(message.messageId);
  if (message.choices.some((choice) => choice.chosen)) keys.answeredMessageIds.add(message.messageId);
}

function buildMessageSettlementKeys(messages: readonly CompanionPublicMessage[]): CompanionMessageSettlementKeys {
  const keys: CompanionMessageSettlementKeys = {
    commandIds: new Set<string>(),
    messageIds: new Set<string>(),
    answeredMessageIds: new Set<string>(),
  };
  for (const message of messages) addMessageSettlementKeys(keys, message);
  return keys;
}

function hasRemovedMessageSettlementKey(
  previous: CompanionPublicMessage,
  next: CompanionPublicMessage,
  keys: CompanionMessageSettlementKeys,
): boolean {
  if (previous.messageId !== next.messageId) return true;
  if (previous.clientCommandId && previous.clientCommandId !== next.clientCommandId) {
    return keys.commandIds.has(previous.clientCommandId);
  }
  return (
    previous.choices.some((choice) => choice.chosen) &&
    !next.choices.some((choice) => choice.chosen) &&
    keys.answeredMessageIds.has(previous.messageId)
  );
}

function isOutboxItemSettled(item: CompanionOutboxItem, keys: CompanionMessageSettlementKeys): boolean {
  if (keys.commandIds.has(item.commandId)) return true;
  const receiptMessageId = typeof item.receipt?.result?.messageId === "string" ? item.receipt.result.messageId : null;
  if (receiptMessageId && keys.messageIds.has(receiptMessageId)) return true;
  return (
    item.commandType === "companion.choice.answer" &&
    item.status === "accepted" &&
    typeof item.payload.messageId === "string" &&
    keys.answeredMessageIds.has(item.payload.messageId)
  );
}

function updateMessageSettlementKeys(
  cache: VisibleOutboxCache | null,
  messages: readonly CompanionPublicMessage[],
): CompanionMessageSettlementKeys {
  if (!cache || cache.messages === messages) return cache?.keys ?? buildMessageSettlementKeys(messages);

  const previous = cache.messages;
  const previousTail = previous.at(-1);
  const nextTail = messages.at(-1);
  if (previous.length > 0 && previousTail && nextTail) {
    if (messages.length === previous.length + 1 && messages[previous.length - 1] === previousTail) {
      const keys = cache.keys;
      addMessageSettlementKeys(keys, nextTail);
      return keys;
    }
    if (
      messages.length === previous.length &&
      previous.length > 1 &&
      previous[previous.length - 2] === messages[messages.length - 2] &&
      !hasRemovedMessageSettlementKey(previousTail, nextTail, cache.keys)
    ) {
      const keys = cache.keys;
      addMessageSettlementKeys(keys, nextTail);
      return keys;
    }
  }
  return buildMessageSettlementKeys(messages);
}

function filterVisibleOutbox(
  messages: readonly CompanionPublicMessage[],
  outbox: readonly CompanionOutboxItem[],
  cache: VisibleOutboxCache | null,
): VisibleOutboxCache {
  const keys = updateMessageSettlementKeys(cache, messages);
  if (cache?.messages === messages && cache.outbox === outbox) return cache;
  const value = outbox.filter((item) => !isOutboxItemSettled(item, keys));
  return { messages, outbox, keys, value };
}

function countNewCompanionMessages(messages: readonly CompanionPublicMessage[], afterSeq: number): number {
  let count = 0;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!message || message.seq <= afterSeq) break;
    if (message.role === "companion") count += 1;
  }
  return count;
}

function hasInlineGenui(text: string): boolean {
  return (
    Boolean(text) && (text.includes("::genui{") || text.toLowerCase().includes("genui")) && GENUI_MARKER_RE.test(text)
  );
}

function setCachedHeight(key: string, height: number): void {
  if (!Number.isFinite(height) || height <= 0) return;
  if (ROW_HEIGHT_CACHE.size >= MAX_HEIGHT_CACHE_ENTRIES && !ROW_HEIGHT_CACHE.has(key)) {
    const first = ROW_HEIGHT_CACHE.keys().next().value;
    if (first !== undefined) ROW_HEIGHT_CACHE.delete(first);
  }
  ROW_HEIGHT_CACHE.set(key, height);
}

function dayKey(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
}

function formatDayDivider(ts: number, locale: string, t: ReturnType<typeof useT>): string {
  const target = new Date(ts);
  const now = new Date();
  const sameDay = (a: Date, b: Date) =>
    a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
  if (sameDay(target, now)) return t("companion.stream.today");
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (sameDay(target, yesterday)) return t("companion.stream.yesterday");
  try {
    return target.toLocaleDateString(locale, {
      month: "short",
      day: "numeric",
      ...(target.getFullYear() !== now.getFullYear() ? { year: "numeric" } : {}),
    });
  } catch {
    return "";
  }
}

function formatShortTime(ts: number, locale?: string): string {
  try {
    return new Date(ts).toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" });
  } catch {
    return "";
  }
}

function formatBytes(bytes?: number | null): string {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function refIcon(kind: CompanionMessageRef["kind"]): IconName {
  switch (kind) {
    case "matter":
      return "goal";
    case "delegation":
      return "child";
    case "agent":
      return "agent";
    case "file":
      return "file";
    case "diff":
      return "compare";
    case "coordination":
      return "tree";
    case "spec":
      return "spec";
  }
}

function refLabel(ref: CompanionMessageRef): string {
  switch (ref.kind) {
    case "matter":
    case "agent":
      return ref.title;
    case "file":
      return ref.path;
    case "diff":
      return ref.path ?? "diff";
    case "coordination":
      return `Graph · ${shortenIdentifier(unscopeIdentifier(ref.coordinationId), 12)}`;
    case "spec":
      return ref.relPath;
    case "delegation":
      return ref.targetCompanionName;
  }
}

function refIdentity(ref: CompanionMessageRef): string {
  switch (ref.kind) {
    case "matter":
      return `matter:${ref.matterId}`;
    case "agent":
      return `agent:${ref.hostId}:${ref.agentId}`;
    case "file":
      return `file:${ref.workspaceId ?? ""}:${ref.path}:${ref.line ?? ""}`;
    case "diff":
      return `diff:${ref.workspaceId}:${ref.path ?? ""}`;
    case "coordination":
      return `coordination:${ref.coordinationId}`;
    case "spec":
      return `spec:${ref.sourceId}:${ref.changeId ?? ""}:${ref.relPath}`;
    case "delegation":
      return `delegation:${ref.delegationId}`;
  }
}

function withOccurrenceKeys<T>(items: readonly T[], baseKey: (item: T) => string): Array<{ item: T; key: string }> {
  const seen = new Map<string, number>();
  return items.map((item) => {
    const base = baseKey(item);
    const occ = (seen.get(base) ?? 0) + 1;
    seen.set(base, occ);
    return { item, key: `${base}#${occ}` };
  });
}

// A locally selected image spans two projections (outbox and Host message).
// Lease the same object URL across their handoff, scoped like other media.
function useSendPreview(companionId: string, key?: string, file?: File) {
  const { host } = useShell();
  const scope = host.scopeForResource?.(companionId);
  const owner = scope ? cacheScopeKey(scope) : "anon";
  const resource = `companion-send:${companionId}:${key}`;
  const [preview, setPreview] = useState(() => (key ? mediaUrlPool.peek(owner, resource) : null));
  useLayoutEffect(() => {
    if (!key) {
      setPreview(null);
      return;
    }
    const url = file ? mediaUrlPool.acquire(owner, resource, file) : mediaUrlPool.retain(owner, resource);
    setPreview(url);
    return () => {
      if (url) mediaUrlPool.release(url);
    };
  }, [owner, resource, key, file]);
  return preview;
}

function imageFrame(ratio = 4 / 3) {
  return {
    style: { "--image-ratio": Math.max(0.72, Math.min(2.2, ratio)) } as CSSProperties,
    "data-tall": ratio < 2 / 3 ? "true" : undefined,
  };
}

function FileCaption({
  name,
  previewKind,
  sizeLabel,
}: {
  name: string;
  previewKind: ReturnType<typeof classifyCompanionArtifactPreview>;
  sizeLabel: string;
}) {
  const t = useT();
  return (
    <>
      <span className="companion-artifact-file-ic" data-kind={previewKind} aria-hidden="true">
        <Icon name={companionArtifactIcon(previewKind)} cls="sm" />
      </span>
      <span className="companion-artifact-file-copy">
        <b className="ell">{name}</b>
        <span className="companion-artifact-file-sub">
          {previewKind !== "binary" ? <span>{t(`companion.artifact.kind.${previewKind}`)}</span> : null}
          {previewKind !== "binary" && sizeLabel ? <span aria-hidden="true">·</span> : null}
          {sizeLabel ? <span className="num">{sizeLabel}</span> : null}
        </span>
      </span>
    </>
  );
}

function PendingAttachment({ file, companionId, previewKey }: { file: File; companionId: string; previewKey: string }) {
  const kind = classifyCompanionArtifactPreview({ name: file.name, mime: file.type });
  const image = kind === "image";
  const lightbox = useImageLightbox();
  const url = useSendPreview(companionId, previewKey, image ? file : undefined);
  const [failed, setFailed] = useState(false);
  const title = [file.name, formatBytes(file.size)].filter(Boolean).join(" · ");
  if (!image || failed)
    return (
      <div className="companion-artifact-file" title={title}>
        <div className="companion-artifact-file-main">
          <FileCaption name={file.name} previewKind={kind} sizeLabel={formatBytes(file.size)} />
        </div>
      </div>
    );
  return (
    <div className="companion-artifact-media" title={title} {...imageFrame(draftImageRatios.get(file))}>
      <button
        type="button"
        className="companion-artifact-thumb-btn is-placeholder"
        aria-label={file.name}
        disabled={!url}
        onClick={(event) =>
          lightbox?.open(
            [
              {
                id: previewKey,
                thumbnail: event.currentTarget,
                name: file.name,
                fileName: file.name,
                previewUrl: url,
                mime: file.type,
                size: file.size,
                loadFull: async () => file,
              },
            ],
            0,
          )
        }
      >
        {url ? (
          <img src={url} alt={file.name} className="companion-artifact-thumb" onError={() => setFailed(true)} />
        ) : null}
      </button>
    </div>
  );
}

function CompanionArtifactCard({
  inline = false,
  previewKey,
  companionId,
  artifact,
  onOpenImage,
  onPreviewArtifact,
}: {
  companionId: string;
  artifact: CompanionArtifact;
  inline?: boolean;
  previewKey?: string | undefined;
  onOpenImage: (item: LightboxImageItem) => void;
  onPreviewArtifact: (artifact: CompanionArtifact) => void;
}) {
  const api = useShell();
  const t = useT();
  const previewKind = classifyCompanionArtifactPreview(artifact);
  const kind = inline ? inlineKind(artifact) : null;
  const media = useInlineMedia(kind, artifact, companionId);
  const frame = useRef<HTMLDivElement>(null);
  const isImage = previewKind === "image";
  const [skipLocal, setSkipLocal] = useState(false);
  const preview = useSendPreview(companionId, isImage && !skipLocal ? previewKey : undefined);
  const { url, blob, error, retry } = useCompanionArtifactUrl(companionId, artifact.artifactId, {
    variant: "full",
    enabled: (inline ? media.enabled : isImage) && !preview && Boolean(artifact.artifactId),
    priority: inline && !media.requested ? 2 : 0,
  });
  const [readyUrl, setReadyUrl] = useState<string | null>(null);
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const [downloading, setDownloading] = useState(false);
  const sizeLabel = formatBytes(artifact.sizeBytes);
  const safeLqip =
    artifact.lqip && /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/i.test(artifact.lqip)
      ? artifact.lqip
      : null;
  const displayUrl = url ?? preview;
  const imgBroken = Boolean(error) || (displayUrl !== null && failedUrl === displayUrl);
  const ws = companionFsWorkspaceId(companionId);
  const revealPath = resolveLocalWorkspaceFilePath(api.host, ws, artifact.sourceRelPath);
  const downloadFilename = resolveDownloadFilename({
    fileName: artifact.name,
    sourcePath: artifact.sourceRelPath,
    mime: artifact.mime,
    fallbackBase: isImage ? "image" : "artifact",
  });
  const loadFullArtifactBlob = async (signal?: AbortSignal): Promise<Blob | null> => {
    if (blob) return blob;
    if (artifact.artifactId && api.host.client.companion) {
      return api.host.client.companion.artifact(companionId, artifact.artifactId, {
        variant: "full",
        ...(signal ? { signal } : {}),
      });
    }
    if (url) {
      const res = await fetch(url, signal ? { signal } : undefined);
      if (res.ok) return res.blob();
    }
    return null;
  };
  const buildLightboxItem = (): LightboxImageItem => {
    const companionClient = api.host.client.companion;
    return {
      id: `companion-art:${companionId}:${artifact.artifactId}`,
      name: artifact.name,
      fileName: downloadFilename,
      mime: artifact.mime,
      previewUrl: displayUrl ?? safeLqip ?? null,
      ...(blob ? { blob } : {}),
      size: artifact.sizeBytes,
      sourcePath: artifact.sourceRelPath ?? null,
      onReveal: revealPath && api.platform.revealPath ? () => api.platform.revealPath?.(revealPath) : undefined,
      ...(artifact.artifactId && companionClient
        ? {
            loadFull: (signal: AbortSignal) =>
              companionClient.artifact(companionId, artifact.artifactId, { variant: "full", signal }),
            loadRawFull: (signal: AbortSignal) =>
              companionClient.artifact(companionId, artifact.artifactId, { variant: "full", signal }),
          }
        : {}),
    };
  };

  if (isImage) {
    const handleImageContextMenu = (e: ReactMouseEvent<HTMLButtonElement>) => {
      if (!displayUrl || imgBroken) return;
      e.preventDefault();
      e.stopPropagation();
      const anchor = e.currentTarget;
      const items: MenuItem[] = [
        {
          label: t("media.lightbox.copy"),
          icon: "copy",
          run: () =>
            void copyMediaImage({
              mode: "image",
              filename: downloadFilename,
              mimeType: artifact.mime,
              loadBlob: () => loadFullArtifactBlob(),
              platform: api.platform,
              overlays: api.overlays,
              t,
            }),
        },
      ];
      if (canCopyFileNatively(api.platform)) {
        items.push({
          label: t("media.copyOriginalImage"),
          icon: "file",
          run: () =>
            void copyMediaImage({
              mode: "file",
              filename: downloadFilename,
              mimeType: artifact.mime,
              loadBlob: () => loadFullArtifactBlob(),
              platform: api.platform,
              overlays: api.overlays,
              t,
            }),
        });
      }
      if (isSvgMedia(artifact.mime, downloadFilename)) {
        items.push({
          label: t("media.copySvgSource"),
          icon: "code",
          run: () =>
            void copyMediaImage({
              mode: "svg-source",
              filename: downloadFilename,
              mimeType: artifact.mime,
              loadBlob: () => loadFullArtifactBlob(),
              platform: api.platform,
              overlays: api.overlays,
              t,
            }),
        });
      }
      items.push({
        label: t("media.lightbox.download"),
        icon: "download",
        run: () =>
          void saveMediaFile({
            filename: downloadFilename,
            mimeType: artifact.mime,
            mode: "downloads",
            loadBlob: () => loadFullArtifactBlob(),
            platform: api.platform,
            overlays: api.overlays,
            t,
          }),
      });
      if (canSaveAsNatively(api.platform)) {
        items.push({
          label: t("media.saveAs"),
          icon: "download",
          run: () =>
            void saveMediaFile({
              filename: downloadFilename,
              mimeType: artifact.mime,
              mode: "save-as",
              loadBlob: () => loadFullArtifactBlob(),
              platform: api.platform,
              overlays: api.overlays,
              t,
            }),
        });
      }
      if (artifact.sourceRelPath) items.push(...fileRevealItems(api, ws, artifact.sourceRelPath));
      items.push(
        { sep: true },
        {
          label: t("media.previewAttachment"),
          icon: "read",
          run: () => onOpenImage({ ...buildLightboxItem(), thumbnail: anchor }),
        },
      );
      api.overlays.menu(anchor, items, { point: { x: e.clientX, y: e.clientY } });
    };
    return (
      <div
        className="companion-artifact-media"
        ref={inline ? media.observe : undefined}
        {...imageFrame(artifact.width && artifact.height ? artifact.width / artifact.height : undefined)}
      >
        {displayUrl && !imgBroken ? (
          <button
            type="button"
            className="companion-artifact-thumb-btn"
            title={[artifact.name, sizeLabel].filter(Boolean).join(" · ")}
            aria-label={artifact.name}
            onClick={(event) => onOpenImage({ ...buildLightboxItem(), thumbnail: event.currentTarget })}
            onContextMenu={handleImageContextMenu}
            aria-busy={readyUrl !== displayUrl}
          >
            {readyUrl !== displayUrl ? <MediaPending /> : null}
            <img
              src={displayUrl}
              alt={artifact.name}
              className="companion-artifact-thumb"
              loading="eager"
              decoding="async"
              onLoad={() => setReadyUrl(displayUrl)}
              onError={() => setFailedUrl(displayUrl)}
              style={safeLqip ? { backgroundImage: `url("${safeLqip}")`, backgroundSize: "cover" } : undefined}
            />
          </button>
        ) : imgBroken ? (
          <button
            type="button"
            className="companion-artifact-thumb-btn is-placeholder"
            aria-label={`${t("media.retry")}: ${artifact.name}`}
            title={error ?? t("media.fullLoadFailed")}
            onClick={() => {
              setSkipLocal(true);
              setFailedUrl(null);
              retry();
            }}
          >
            <Icon name="reload" cls="sm" />
            <span className="ell">{artifact.name}</span>
          </button>
        ) : (
          <div
            className="companion-artifact-thumb-btn is-placeholder"
            aria-busy="true"
            style={safeLqip ? { backgroundImage: `url("${safeLqip}")`, backgroundSize: "cover" } : undefined}
          >
            <MediaPending />
          </div>
        )}
      </div>
    );
  }

  const openFilePreview = () => {
    frame.current?.querySelector("video")?.pause();
    onPreviewArtifact(artifact);
  };

  const runFileDownload = (mode: SaveClientFileMode = "downloads") => {
    if (!artifact.artifactId || !api.host.client.companion || downloading) return;
    setDownloading(true);
    void saveMediaFile({
      filename: downloadFilename,
      mimeType: artifact.mime,
      mode,
      loadBlob: () => loadFullArtifactBlob(),
      platform: api.platform,
      overlays: api.overlays,
      t,
    }).finally(() => {
      setDownloading(false);
    });
  };

  const handleFileContextMenu = (e: ReactMouseEvent<HTMLButtonElement>) => {
    if (!artifact.artifactId || !api.host.client.companion) return;
    e.preventDefault();
    e.stopPropagation();
    const items: MenuItem[] = [
      {
        label: t("companion.artifact.preview"),
        icon: "read",
        run: openFilePreview,
      },
      { sep: true },
    ];
    if (canCopyFileNatively(api.platform)) {
      items.push({
        label: t("media.copyFile"),
        icon: "copy",
        run: () =>
          void copyMediaFile({
            filename: downloadFilename,
            mimeType: artifact.mime,
            loadBlob: () => loadFullArtifactBlob(),
            platform: api.platform,
            overlays: api.overlays,
            t,
          }),
      });
    }
    if (isTextLikeAttachment(artifact.mime, downloadFilename)) {
      items.push({
        label: t("media.copyFileText"),
        icon: "copy",
        run: () =>
          void copyMediaFileText({
            loadBlob: () => loadFullArtifactBlob(),
            platform: api.platform,
            overlays: api.overlays,
            t,
          }),
      });
    }
    items.push({
      label: t("media.downloadAttachment"),
      icon: "download",
      run: () => runFileDownload("downloads"),
    });
    if (canSaveAsNatively(api.platform)) {
      items.push({
        label: t("media.saveAs"),
        icon: "download",
        run: () => runFileDownload("save-as"),
      });
    }
    if (artifact.sourceRelPath) items.push(...fileRevealItems(api, ws, artifact.sourceRelPath));
    api.overlays.menu(e.currentTarget, items, { point: { x: e.clientX, y: e.clientY } });
  };

  const file = (
    <div className="companion-artifact-file" data-kind={previewKind}>
      <button
        type="button"
        className="companion-artifact-file-main"
        aria-label={`${t("companion.artifact.preview")}: ${artifact.name}`}
        onClick={openFilePreview}
        onContextMenu={handleFileContextMenu}
      >
        <FileCaption name={artifact.name} previewKind={previewKind} sizeLabel={sizeLabel} />
      </button>
      <RevealFileButton t={t} platform={api.platform} path={revealPath} />
      {artifact.artifactId && api.host.client.companion ? (
        <button
          type="button"
          className="ibtn sm companion-artifact-dl"
          aria-label={`${t("common.download")} ${artifact.name}`}
          data-tip={t("common.download")}
          disabled={downloading}
          onClick={(e) => {
            e.stopPropagation();
            runFileDownload(e.altKey && canSaveAsNatively(api.platform) ? "save-as" : "downloads");
          }}
        >
          <Icon name="download" cls="xs" />
        </button>
      ) : null}
    </div>
  );
  if (kind !== "video" && kind !== "mermaid") return file;
  return (
    <div ref={media.observe} className="companion-inline-card" data-kind={kind}>
      <div className="companion-inline-frame" ref={frame}>
        <InlinePreview
          artifact={artifact}
          kind={kind}
          url={url}
          blob={blob}
          error={error}
          retry={retry}
          requested={media.requested}
          onPlay={media.onPlay}
        />
      </div>
      {file}
    </div>
  );
}

function CompanionFailureSystemCard({
  msg,
  turn,
  originMsg,
  locale,
  onRetry,
  onCheck,
  onEditPrompt,
  onOpenProviders,
  onOpenSettings,
  onInspectTurn,
}: {
  msg: CompanionPublicMessage;
  turn: CompanionTurn | null;
  originMsg: CompanionPublicMessage | null;
  locale: string;
  onRetry?: ((turnId: string) => Promise<unknown>) | undefined;
  onCheck?: ((turnId: string) => Promise<unknown>) | undefined;
  onEditPrompt?: ((text: string) => void) | undefined;
  onOpenProviders?: (() => void) | undefined;
  onOpenSettings?: (() => void) | undefined;
  onInspectTurn?: ((turnId: string) => void) | undefined;
}) {
  const t = useT();
  const api = useShell();
  const [busy, setBusy] = useState<"retry" | "check" | null>(null);

  const parsedNotice = extractRawErrorFromNotice(msg.text);
  const view = buildCompanionFailureView({
    turn,
    errorText: parsedNotice.rawError ?? msg.text,
    status: turn?.status ?? (parsedNotice.isMissingReply ? "failed" : null),
    publicDelivery: turn?.publicDelivery ?? msg.execSummary?.publicDelivery ?? null,
  });

  const retryAt = view.retryAt;
  const [retryActive, setRetryActive] = useState(() => Boolean(retryAt && retryAt > Date.now()));
  const nowMs = useNow(retryActive, 1000);
  const retryWaitSec = retryAt && retryAt > nowMs ? Math.max(1, Math.ceil((retryAt - nowMs) / 1000)) : 0;

  useEffect(() => {
    setRetryActive(Boolean(retryAt && retryAt > nowMs));
  }, [retryAt, nowMs]);

  const turnId = turn?.turnId ?? msg.turnId;
  const promptToEdit = originMsg?.text ?? turn?.inputPreview ?? "";

  const handleRetry = async () => {
    if (!turnId || !onRetry || busy) return;
    setBusy("retry");
    try {
      await onRetry(turnId);
    } finally {
      setBusy(null);
    }
  };

  const handleCheck = async () => {
    if (!turnId || !onCheck || busy) return;
    setBusy("check");
    try {
      await onCheck(turnId);
    } finally {
      setBusy(null);
    }
  };

  return (
    <section className="companion-failure-card" data-tone={view.tone} role="status">
      <div className="companion-failure-head">
        <span className="companion-failure-ic" data-tone={view.tone} aria-hidden="true">
          <Icon name={view.tone === "error" ? "shield" : "info"} cls="sm" />
        </span>
        <div className="companion-failure-copy">
          <div className="companion-failure-title-row">
            <b>{t(view.titleKey as Parameters<typeof t>[0])}</b>
            <span className="companion-msg-time">{formatShortTime(msg.createdAt, locale)}</span>
          </div>
          <p className="companion-failure-body">{t(view.bodyKey as Parameters<typeof t>[0])}</p>
        </div>
      </div>

      {view.rawDetail && view.rawDetail !== "Turn ended without a public reply." ? (
        <div className="companion-failure-detail">
          <Disclosure summary={t("companion.failure.technicalDetail")} variant="pill">
            <div className="companion-failure-detail-head">
              <span className="companion-failure-detail-lbl">{t("companion.failure.technicalDetail")}</span>
              <button
                type="button"
                className="btn xs ghost"
                onClick={() => {
                  if (!view.rawDetail) return;
                  void writeClipboardText(view.rawDetail).then((ok) => {
                    if (ok) api.overlays.toast(t("msg.copied"));
                  });
                }}
              >
                <Icon name="copy" cls="xs" />
                <span>{t("error.copyDetails")}</span>
              </button>
            </div>
            <pre className="companion-failure-raw mono">{view.rawDetail}</pre>
          </Disclosure>
        </div>
      ) : null}

      <div className="companion-failure-acts">
        {view.canCheck && turnId && onCheck ? (
          <button type="button" className="btn xs primary" disabled={busy !== null} onClick={() => void handleCheck()}>
            {busy === "check" ? <span className="spin" /> : <Icon name="reload" cls="xs" />}
            <span>{t("companion.failure.checkStatus")}</span>
          </button>
        ) : null}
        {view.canRetry && turnId && onRetry ? (
          <button
            type="button"
            className={`btn xs num${view.canCheck ? "" : " primary"}`}
            disabled={busy !== null || retryWaitSec > 0}
            onClick={() => void handleRetry()}
          >
            {busy === "retry" ? (
              <span className="spin" />
            ) : (
              <Icon name={retryWaitSec > 0 ? "clock" : "reload"} cls="xs" />
            )}
            <span>{retryWaitSec > 0 ? t("companion.failure.retryIn", { s: retryWaitSec }) : t("common.retry")}</span>
          </button>
        ) : null}
        {promptToEdit && onEditPrompt ? (
          <button
            type="button"
            className="btn xs"
            onClick={() => onEditPrompt(parseQuotedMessage(promptToEdit).body || promptToEdit)}
          >
            <Icon name="edit" cls="xs" />
            <span>{t("companion.failure.editResend")}</span>
          </button>
        ) : null}
        {view.canOpenProviders && onOpenProviders ? (
          <button type="button" className="btn xs" onClick={onOpenProviders}>
            <Icon name="key" cls="xs" />
            <span>{t("companion.failure.openProviders")}</span>
          </button>
        ) : null}
        {view.canOpenSettings && onOpenSettings ? (
          <button type="button" className="btn xs" onClick={onOpenSettings}>
            <Icon name="gear" cls="xs" />
            <span>{t("companion.view.settings")}</span>
          </button>
        ) : null}
        {turnId && onInspectTurn ? (
          <button type="button" className="btn xs ghost" onClick={() => onInspectTurn(turnId)}>
            <span>{t("companion.turn.detail")}</span>
            <Icon name="chev" cls="xs" />
          </button>
        ) : null}
      </div>
    </section>
  );
}

function EmptyPortrait({ companion, turns }: { companion: CompanionSummary; turns: readonly CompanionTurn[] }) {
  const api = useShell();
  const t = useT();
  const companionStatus = useCompanionStatus(companion);
  const locale = useLocale();
  const {
    patted,
    patTier,
    squished,
    bubble: patBubble,
    pat,
    pressHandlers,
  } = usePatReaction(companion.appearance.speciesId, locale, companion.appearance.customAvatar?.patLines);
  const sanctuaryPose = useLiveCompanionPose(companion.companionId, companionStatus.pose, turns);
  return (
    <div className="companion-empty-stage">
      <div className="companion-empty-aura" aria-hidden="true" />
      <button
        type="button"
        className="companion-sanctuary-avatar"
        aria-label={`${companion.name} · ${t("companion.pat")}`}
        {...pressHandlers}
        onClick={() => {
          triggerHaptic(api.platform, api.ui, "selection");
          pat();
        }}
      >
        <CompanionAvatar
          companionId={companion.companionId}
          appearance={companion.appearance}
          followWork
          state={sanctuaryPose}
          size={108}
          patted={patted}
          patTier={patTier}
          squished={squished}
          motion="hero"
        />
      </button>
      <CompanionPatBubble line={patBubble} />
    </div>
  );
}

type VirtualStreamItem =
  | { kind: "date"; key: string; at: number }
  | {
      kind: "message";
      key: string;
      message: CompanionPublicMessage;
      groupPrev: boolean;
      groupNext: boolean;
    };

interface StreamItemsCache {
  messages: readonly CompanionPublicMessage[];
  items: VirtualStreamItem[];
  messageItemIndexes: number[];
  getItemKey: (index: number) => string | number;
}

interface LinkedDelegationsCacheEntry {
  refs: readonly CompanionMessageRef[];
  source: ReadonlyMap<string, CompanionDelegation>;
  value: readonly CompanionDelegation[];
}

function resolveLinkedDelegations(
  message: CompanionPublicMessage,
  delegationsById: ReadonlyMap<string, CompanionDelegation>,
): readonly CompanionDelegation[] {
  if (message.role !== "companion") return EMPTY_LINKED_DELEGATIONS;
  const linked = message.refs
    .filter((ref): ref is Extract<CompanionMessageRef, { kind: "delegation" }> => ref.kind === "delegation")
    .map((ref) => delegationsById.get(ref.delegationId))
    .filter(
      (delegation): delegation is CompanionDelegation =>
        delegation?.status === "needs_input" || Boolean(delegation?.resultArtifacts.length),
    );
  return linked.length > 0 ? linked : EMPTY_LINKED_DELEGATIONS;
}

function messageHasAttachments(message: CompanionPublicMessage | undefined): boolean {
  return Boolean(
    message &&
      (message.choices.length > 0 ||
        (message.role !== "user" && message.artifacts.length > 0) ||
        message.refs.length > 0),
  );
}

function buildMessageVirtualItem(
  messages: readonly CompanionPublicMessage[],
  index: number,
): Extract<VirtualStreamItem, { kind: "message" }> {
  const msg = messages[index];
  if (msg === undefined) {
    throw new RangeError(`Companion message index out of bounds: ${index}`);
  }
  const day = dayKey(msg.createdAt);
  const prev = messages[index - 1];
  const next = messages[index + 1];
  const groupPrev =
    prev !== undefined &&
    msg.role !== "system" &&
    prev.role === msg.role &&
    dayKey(prev.createdAt) === day &&
    !messageHasAttachments(prev);
  const groupNext =
    next !== undefined &&
    msg.role !== "system" &&
    next.role === msg.role &&
    dayKey(next.createdAt) === day &&
    !messageHasAttachments(msg);
  return {
    kind: "message",
    key: msg.messageId,
    message: msg,
    groupPrev,
    groupNext,
  };
}

function buildStreamItems(messages: readonly CompanionPublicMessage[]): StreamItemsCache {
  const items: VirtualStreamItem[] = [];
  const messageItemIndexes: number[] = [];
  let prevDay: string | null = null;
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (!msg) continue;
    const day = dayKey(msg.createdAt);
    if (day !== prevDay) {
      prevDay = day;
      items.push({ kind: "date", key: `day:${day}:${msg.messageId}`, at: msg.createdAt });
    }
    messageItemIndexes[i] = items.length;
    items.push(buildMessageVirtualItem(messages, i));
  }
  return { messages, items, messageItemIndexes, getItemKey: (index) => items[index]?.key ?? index };
}

function patchTailMessage(
  cache: StreamItemsCache,
  messages: readonly CompanionPublicMessage[],
): StreamItemsCache | null {
  const lastIndex = messages.length - 1;
  if (lastIndex < 0 || cache.messages.length !== messages.length) return null;
  const previousTail = cache.messages[lastIndex];
  const nextTail = messages[lastIndex];
  if (!previousTail || !nextTail || previousTail === nextTail || previousTail.messageId !== nextTail.messageId)
    return null;
  if (lastIndex > 0 && cache.messages[lastIndex - 1] !== messages[lastIndex - 1]) return null;
  if (dayKey(previousTail.createdAt) !== dayKey(nextTail.createdAt)) return null;
  const itemIndex = cache.messageItemIndexes[lastIndex];
  if (itemIndex === undefined) return null;
  const nextItems = cache.items.slice();
  nextItems[itemIndex] = buildMessageVirtualItem(messages, lastIndex);
  if (lastIndex > 0) {
    const previousItemIndex = cache.messageItemIndexes[lastIndex - 1];
    if (previousItemIndex !== undefined) {
      nextItems[previousItemIndex] = buildMessageVirtualItem(messages, lastIndex - 1);
    }
  }
  // A text delta leaves every key intact. Changing the key function makes
  // the virtualizer discard measurements for the entire window.
  return { ...cache, messages, items: nextItems };
}

function appendTailMessage(
  cache: StreamItemsCache,
  messages: readonly CompanionPublicMessage[],
): StreamItemsCache | null {
  if (messages.length !== cache.messages.length + 1 || cache.messages.length === 0) return null;
  const previousTail = cache.messages.at(-1);
  const nextTail = messages.at(-1);
  if (!previousTail || !nextTail || messages[cache.messages.length - 1] !== previousTail) return null;
  if (nextTail.seq <= previousTail.seq) return null;
  const nextItems = cache.items.slice();
  const previousItemIndex = cache.messageItemIndexes[cache.messages.length - 1];
  const nextDay = dayKey(nextTail.createdAt);
  const previousDay = dayKey(previousTail.createdAt);
  if (previousItemIndex !== undefined) {
    nextItems[previousItemIndex] = buildMessageVirtualItem(messages, cache.messages.length - 1);
  }
  if (nextDay !== previousDay) {
    nextItems.push({ kind: "date", key: `day:${nextDay}:${nextTail.messageId}`, at: nextTail.createdAt });
  }
  const messageItemIndexes = [...cache.messageItemIndexes, nextItems.length];
  nextItems.push(buildMessageVirtualItem(messages, messages.length - 1));
  return { messages, items: nextItems, messageItemIndexes, getItemKey: (index) => nextItems[index]?.key ?? index };
}

type ReplyPhase = Exclude<CompanionStreamPhase["phase"], "queued" | "waiting">;

/** Measure only ordinary progress. Links, cards and active search results
 * must stay reachable even when the pane becomes narrow. */
function ProgressBody({ children, reveal, onRead }: { children: ReactNode; reveal: boolean; onRead: () => void }) {
  const t = useT();
  const ref = useRef<HTMLDivElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [overflow, setOverflow] = useState(false);
  const open = expanded || reveal;
  const fromHeight = useRef(0);
  // Only a reader's toggle animates. Search and direct links must expose
  // their full target before the scroll anchor is resolved.
  useLayoutEffect(() => {
    const el = ref.current;
    const from = fromHeight.current;
    fromHeight.current = 0;
    if (!el || !from || reveal || !canAnimateStage()) return;
    const to = el.offsetHeight;
    if (!to || to === from) return;
    const style = getComputedStyle(el);
    const animation = el.animate(
      [
        { height: `${from}px`, overflow: "clip", display: "block" },
        { height: `${to}px`, overflow: "clip", display: "block" },
      ],
      {
        duration: open ? motionTime(style, "--motion-overlay", 220) : motionTime(style, "--motion-surface", 180),
        easing: style.getPropertyValue("--ease-standard").trim() || "ease-out",
      },
    );
    return () => animation.cancel();
  }, [open, reveal]);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || open) return;
    const measure = () => {
      // A collapsing body is temporarily as tall as the full text. Keep
      // the toggle mounted and focused until the final clamp is visible.
      if (el.getAnimations?.().some((a) => a.playState === "running")) return;
      setOverflow(el.scrollHeight > el.clientHeight + 1);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [open]);
  return (
    <>
      <div ref={ref} className="companion-msg-body prose-a" data-progress-preview={!open || undefined}>
        {children}
      </div>
      {overflow && !reveal ? (
        <button
          type="button"
          className="user-fold-btn"
          aria-expanded={expanded}
          onClick={() => {
            if (!expanded) onRead();
            fromHeight.current = ref.current?.offsetHeight ?? 0;
            setExpanded(!expanded);
          }}
        >
          <Icon name="chev" cls={`xs user-fold-chev${expanded ? " is-open" : ""}`} />
          <span>{t(expanded ? "thread.collapseMsg" : "thread.expandMsgCompact")}</span>
        </button>
      ) : null}
    </>
  );
}

/** Keep short pauses quiet. A new public message remounts this indicator,
 * while brief tool calls leave the dots and the last steady label in place. */
function CompanionTypingBubble({ phase }: { phase: ReplyPhase | null }) {
  const t = useT();
  const [labelPhase, setLabelPhase] = useState<ReplyPhase | null>(null);
  useEffect(() => {
    if (!phase || phase === labelPhase) return;
    const timer = setTimeout(() => setLabelPhase(phase), labelPhase ? 800 : 2000);
    return () => clearTimeout(timer);
  }, [phase, labelPhase]);
  const label = phase && labelPhase ? t(`companion.phase.${labelPhase}`).replace(/…$/, "") : null;
  return (
    <>
      <div className="companion-typing-bubble">
        <LoadingDots className="companion-stream-dots" />
        {label ? (
          <span className="companion-typing-label ell">
            <ActivityLabel active>{label}</ActivityLabel>
          </span>
        ) : null}
      </div>
      {!label ? <span className="sr-only">{t("companion.typing.label")}</span> : null}
    </>
  );
}

export interface CompanionStreamProps {
  hostId: string | null;
  companion: CompanionSummary;
  /** Optional custom persona greeting shown in a warm opening bubble when the conversation is empty. */
  greeting?: string | null;
  /** Optional persona tone subtitle shown quietly in the Empty Companion Sanctuary. */
  tone?: string | null;
  /** Public messages in Host sequence order, including progress. */
  messages: readonly CompanionPublicMessage[];
  turns?: readonly CompanionTurn[];
  permissions?: readonly CompanionPendingPermission[];
  status: string;
  error: string | null;
  hasOlder: boolean;
  hasNewer: boolean;
  loadingOlder: boolean;
  loadingNewer: boolean;
  loadOlder: (limit?: number) => Promise<void>;
  loadNewer: (limit?: number) => Promise<void>;
  reload: (forceTail?: boolean) => Promise<void>;
  scrollAnchorSeq: number | null;
  setScrollAnchorSeq: (seq: number | null) => void;
  activity?: ReplyPhase | "pending" | null;
  replyTurnId?: string | null;
  /** The phone header owns the portrait for this Talk surface. */
  mobileHeader?: boolean;
  outbox: readonly CompanionOutboxItem[];
  disconnectNoticeVisible: boolean;
  voice: ReturnType<typeof useCompanionVoice>;
  onAnswerChoice: (messageId: string, choiceId: string, note?: string) => Promise<unknown>;
  onAnswerPermission?:
    | ((turnId: string, requestId: string, decision: "allow" | "allow_always" | "deny") => Promise<unknown>)
    | undefined;
  onUpgradePermissionAndApprove?: ((turnId: string, requestId: string) => Promise<unknown>) | undefined;
  onRetryTurn?: ((turnId: string) => Promise<unknown>) | undefined;
  onCheckTurn?: ((turnId: string) => Promise<unknown>) | undefined;
  onWithdrawQueued?: ((turnId: string, restoreText: string) => Promise<unknown>) | undefined;
  onMarkRead?: ((lastReadSeq: number) => Promise<unknown>) | undefined;
  onQuoteReply?: ((quote: CompanionReplyQuote) => void) | undefined;
  onOpenProviders?: (() => void) | undefined;
  onOpenSettings?: (() => void) | undefined;
  onReconcileOutbox: (commandId?: string) => Promise<unknown>;
  onRetryOutbox: (commandId: string) => Promise<unknown>;
  onDismissOutbox: (commandId: string) => Promise<void>;
  onUsePrompt: (text: string) => void;
  searchMatchIds?: readonly string[] | undefined;
  activeSearchMsgId?: string | null | undefined;
  /** When true, CompanionTalkView renders the shared full-stage ambient backdrop behind both stream and composer. */
  stageHandlesBackdrop?: boolean | undefined;
  /** Resume following the live tail when the user submits a message. */
  onRegisterFollowOnSend?: ((fn: (() => void) | null) => void) | undefined;
}

export const CompanionStream = memo(function CompanionStream({
  hostId,
  companion,
  greeting,
  tone,
  messages,
  turns = [],
  permissions = [],
  status,
  error,
  hasOlder,
  hasNewer,
  loadingOlder,
  loadingNewer,
  loadOlder,
  loadNewer,
  reload,
  scrollAnchorSeq,
  setScrollAnchorSeq,
  activity,
  replyTurnId,
  mobileHeader = false,
  outbox,
  disconnectNoticeVisible,
  voice,
  onAnswerChoice,
  onAnswerPermission,
  onUpgradePermissionAndApprove,
  onRetryTurn,
  onCheckTurn,
  onWithdrawQueued,
  onMarkRead,
  onQuoteReply,
  onOpenProviders,
  onOpenSettings,
  onReconcileOutbox,
  onRetryOutbox,
  onDismissOutbox,
  onUsePrompt,
  searchMatchIds,
  activeSearchMsgId = null,
  stageHandlesBackdrop = false,
  onRegisterFollowOnSend,
}: CompanionStreamProps) {
  const api = useShell();
  const t = useT();
  const locale = useLocale();
  const { peekRun, openFile } = useCompanionActions();
  const { workers, sendWorker, stopWorker } = useCompanionWorkers(messages.length ? companion.companionId : null);
  const workersByMessageId = useMemo(() => {
    const grouped = new Map<string, CompanionWorkerSession[]>();
    for (const worker of workers) {
      if (!worker.originMessageId) continue;
      const group = grouped.get(worker.originMessageId);
      if (group) group.push(worker);
      else grouped.set(worker.originMessageId, [worker]);
    }
    // The Work panel sorts by last update. Keep chat controls still when a sibling reports.
    for (const group of grouped.values())
      group.sort((a, b) => a.createdAt - b.createdAt || a.workerId.localeCompare(b.workerId));
    return grouped;
  }, [workers]);
  const delegationMessageIdsRef = useRef<{
    messages: readonly CompanionPublicMessage[];
    ids: Set<string>;
  } | null>(null);
  const delegationMessageIds = useMemo(() => {
    const previous = delegationMessageIdsRef.current;
    if (previous?.messages === messages) return previous.ids;
    if (previous && previous.messages.length === messages.length && messages.length > 0) {
      let changedIndex = messages.length - 1;
      while (changedIndex >= 0 && previous.messages[changedIndex] === messages[changedIndex]) changedIndex--;
      if (changedIndex === -1) {
        delegationMessageIdsRef.current = { messages, ids: previous.ids };
        return previous.ids;
      }
      if (changedIndex === messages.length - 1) {
        const previousTail = previous.messages[changedIndex];
        const nextTail = messages[changedIndex];
        const previousHasRef = previousTail ? messageHasDelegationRef(previousTail) : false;
        const nextHasRef = nextTail ? messageHasDelegationRef(nextTail) : false;
        if (!previousHasRef && !nextHasRef) {
          delegationMessageIdsRef.current = { messages, ids: previous.ids };
          return previous.ids;
        }
        const ids = new Set(previous.ids);
        if (previousTail && messageHasDelegationRef(previousTail)) ids.delete(previousTail.messageId);
        if (nextTail && messageHasDelegationRef(nextTail)) ids.add(nextTail.messageId);
        delegationMessageIdsRef.current = { messages, ids };
        return ids;
      }
    }
    const ids = new Set<string>();
    for (const message of messages) {
      if (messageHasDelegationRef(message)) ids.add(message.messageId);
    }
    delegationMessageIdsRef.current = { messages, ids };
    return ids;
  }, [messages]);
  const {
    delegations,
    targets: delegationTargets,
    replyDelegation,
  } = useCompanionDelegations(delegationMessageIds.size > 0 ? companion.companionId : null);
  const triggers = useCompanionSlice(companion.companionId, (s) => s.companionTriggers?.[companion.companionId]);
  const delegationsById = useMemo(() => new Map(delegations.map((d) => [d.delegationId, d])), [delegations]);
  const triggersById = useMemo(() => new Map(triggers?.map((tr) => [tr.triggerId, tr])), [triggers]);
  const lightbox = useImageLightbox();
  const backdrop = useCompanionBackdrop(companion.companionId, companion.appearance.backdropPreset);
  const [previewArtifact, setPreviewArtifact] = useState<CompanionArtifact | null>(null);
  const [highlightedMsgId, setHighlightedMsgId] = useState<string | null>(null);
  const [unseenCount, setUnseenCount] = useState(0);
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastMarkedReadSeqRef = useRef<number>(companion.lastReadSeq ?? 0);
  const lastSeenTailSeqRef = useRef<number>(0);
  const restoredAnchorCompanionRef = useRef<string | null>(null);

  const turnsById = useMemo(() => new Map(turns.map((turn) => [turn.turnId, turn])), [turns]);
  const messagesById = useMemo(() => {
    // Origin-message lookup is only used by failure notices. Avoid rebuilding an
    // index over the whole transcript for ordinary streaming turns. Delegation
    // rows also need the index while a delegation reference is present.
    const hasFailureTurn = turns.some((turn) => turn.status === "failed" || turn.status === "unknown");
    if (!hasFailureTurn && delegationMessageIds.size === 0) return EMPTY_MESSAGE_BY_ID;
    return new Map(messages.map((message) => [message.messageId, message]));
  }, [delegationMessageIds, messages, turns]);
  const searchMatchSet = useMemo(() => new Set(searchMatchIds ?? []), [searchMatchIds]);
  const linkedDelegationsCacheRef = useRef(new Map<string, LinkedDelegationsCacheEntry>());
  const linkedDelegationsByMessageId = useMemo(() => {
    const previous = linkedDelegationsCacheRef.current;
    const next = new Map<string, LinkedDelegationsCacheEntry>();
    for (const messageId of delegationMessageIds) {
      const message = messagesById.get(messageId);
      if (!message) continue;
      const cached = previous.get(message.messageId);
      if (cached && cached.refs === message.refs && cached.source === delegationsById) {
        next.set(message.messageId, cached);
        continue;
      }
      next.set(message.messageId, {
        refs: message.refs,
        source: delegationsById,
        value: resolveLinkedDelegations(message, delegationsById),
      });
    }
    linkedDelegationsCacheRef.current = next;
    return next;
  }, [delegationsById, delegationMessageIds, messagesById]);
  // Artifact lookup is interaction-driven. Do not flatten every artifact on every
  // streaming delta when most frames never open a link.
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const getAllConversationArtifacts = useCallback(() => {
    const out: CompanionArtifact[] = [];
    for (const message of messagesRef.current) {
      for (const artifact of message.artifacts) out.push(artifact);
    }
    return out;
  }, []);

  const wrapRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const [atBottom, setAtBottom] = useState(
    () => loadCompanionSavedScrollAnchor(companion.companionId)?.atBottom ?? true,
  );
  const [expandedRefs, setExpandedRefs] = useState<Record<string, boolean>>({});
  const [rawUserMsgIds, setRawUserMsgIds] = useState<Record<string, boolean>>({});
  const [revealedTouchId, setRevealedTouchId] = useState<string | null>(null);
  const [answeringChoice, setAnsweringChoice] = useState<string | null>(null);
  const [copiedMsgId, setCopiedMsgId] = useState<string | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [viewportBucket, setViewportBucket] = useState("wide");
  const viewportWidth = useRef(0);
  const autoReadDoneRef = useRef<Set<string>>(new Set());
  const mountHighWaterRef = useRef<{ companionId: string; seeded: boolean; maxSeq: number }>({
    companionId: companion.companionId,
    seeded: false,
    maxSeq: 0,
  });
  const arrival = useRef<{ id: string; seq: number } | null>(null);

  useEffect(
    () => () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    },
    [],
  );

  const handleCopyMessage = useCallback(
    (msg: CompanionPublicMessage) => {
      void writeClipboardText(msg.text).then((ok) => {
        if (!ok) {
          api.overlays.toast(t("common.copyFailed"), { kind: "err" });
          return;
        }
        triggerHaptic(api.platform, api.ui, "light");
        setCopiedMsgId(msg.messageId);
        if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
        copyTimerRef.current = setTimeout(() => setCopiedMsgId(null), 1600);
      });
    },
    [api.overlays, api.platform, api.ui, t],
  );

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const update = () => {
      const tier = document.documentElement.dataset.tier || "wide";
      const width = el.clientWidth;
      if (width <= 0) return;
      viewportWidth.current = width;
      const bucket = `${tier}:${Math.max(1, Math.round(width / 160))}`;
      setViewportBucket(bucket);
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Defensively filter outbox entries against settled messages.
  const visibleOutboxCacheRef = useRef<VisibleOutboxCache | null>(null);
  const visibleOutbox = useMemo(() => {
    const next = filterVisibleOutbox(messages, outbox, visibleOutboxCacheRef.current);
    visibleOutboxCacheRef.current = next;
    return next.value;
  }, [messages, outbox]);

  const streamItemsCacheRef = useRef<StreamItemsCache | null>(null);
  const { items, getItemKey } = useMemo(() => {
    const previous = streamItemsCacheRef.current;
    const next =
      (previous && patchTailMessage(previous, messages)) ??
      (previous && appendTailMessage(previous, messages)) ??
      buildStreamItems(messages);
    streamItemsCacheRef.current = next;
    return next;
  }, [messages]);

  const tabHidden = useTabHidden();
  const windowForeground = useWindowForeground();
  const overlayCovered = useOptionalUi((s) => s.settings !== null || s.onboarding, false);
  const getRowCacheKey = useCallback(
    (rowKey: string) => `${hostId ?? "local"}::${companion.companionId}::${viewportBucket}::${rowKey}`,
    [hostId, companion.companionId, viewportBucket],
  );
  const getRowCacheKeyRef = useRef(getRowCacheKey);
  getRowCacheKeyRef.current = getRowCacheKey;
  const cssZoom = useCssZoom();
  const cssZoomRef = useRef(cssZoom);
  cssZoomRef.current = cssZoom;
  const atBottomRef = useRef(atBottom);
  const [tailMotion] = useState(createTailMotion);
  const following = atBottom && !hasNewer && scrollAnchorSeq === null;
  const setFollowing = useCallback(
    (next: boolean) => {
      if (!next) tailMotion.cancel();
      atBottomRef.current = next;
      setAtBottom(next);
    },
    [tailMotion],
  );
  const listRef = useRef<HTMLDivElement>(null);
  const readProgress = useCallback(() => {
    const el = scrollRef.current;
    // A user opening earlier progress is reading it. Don't pull its first
    // line out of view just to keep the last line pinned.
    if (el && el.scrollHeight > el.clientHeight + 1) setFollowing(false);
  }, [setFollowing]);
  const innerRef = useRef<HTMLDivElement>(null);
  const [scrollMargin, setScrollMargin] = useState(0);
  const marginMeasuredRef = useRef<{ cssZoom: number; hasOlder: boolean } | null>(null);
  const programmaticScrollAtRef = useRef(0);
  const prevScrollTopRef = useRef(0);
  const lastAutoOlderAtRef = useRef(0);
  const lastAutoNewerAtRef = useRef(0);
  const loadingOlderInFlightRef = useRef(false);
  const loadingNewerInFlightRef = useRef(false);
  const showOlderLoading = useDelayedPending(loadingOlder, 180);
  const showNewerLoading = useDelayedPending(loadingNewer, 180);
  const measuredKeysRef = useRef<{ companionId: string; keys: Set<string | number | bigint> }>({
    companionId: companion.companionId,
    keys: new Set(),
  });
  if (measuredKeysRef.current.companionId !== companion.companionId) {
    measuredKeysRef.current = { companionId: companion.companionId, keys: new Set() };
    prevScrollTopRef.current = 0;
    lastAutoOlderAtRef.current = 0;
    lastAutoNewerAtRef.current = 0;
  }

  // biome-ignore lint/correctness/useExhaustiveDependencies: re-measure scrollMargin when zoom, older pager, or initial list mount changes
  useLayoutEffect(() => {
    const list = listRef.current;
    const scroller = scrollRef.current;
    if (!list || !scroller || tabHidden) return;
    let deferredMeasure = false;
    const measureMargin = () => {
      if (isKeyboardAnimating() || isComposerMorphing()) {
        deferredMeasure = true;
        return;
      }
      if (scroller.clientHeight <= 0) return;
      const visualOffset = list.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
      const next = Math.max(0, Math.round(visualOffset / cssZoomRef.current - tailMotion.offset + scroller.scrollTop));
      marginMeasuredRef.current = { cssZoom: cssZoomRef.current, hasOlder };
      setScrollMargin((prev) => (Math.abs(prev - next) > 1 ? next : prev));
    };
    const prevMeasured = marginMeasuredRef.current;
    const needsSyncMeasure =
      !prevMeasured ||
      prevMeasured.cssZoom !== cssZoom ||
      prevMeasured.hasOlder !== hasOlder ||
      typeof ResizeObserver === "undefined";
    if (needsSyncMeasure) {
      measureMargin();
    }
    const stopKeyboardAnim = subscribeKeyboardAnimating((animating) => {
      if (!animating && deferredMeasure) {
        deferredMeasure = false;
        measureMargin();
      }
    });
    if (typeof ResizeObserver === "undefined") return stopKeyboardAnim;
    const ro = new ResizeObserver(measureMargin);
    ro.observe(scroller);
    let sib = list.previousElementSibling;
    while (sib) {
      ro.observe(sib);
      sib = sib.previousElementSibling;
    }
    return () => {
      stopKeyboardAnim();
      ro.disconnect();
    };
  }, [cssZoom, hasOlder, items.length, tabHidden, tailMotion]);

  const scrollToFn = useCallback<typeof elementScroll>((offset, options, instance) => {
    const now = Date.now();
    programmaticScrollAtRef.current = now;

    elementScroll(offset, options, instance);
  }, []);

  const estimateCompanionRow = useCallback(
    (index: number) => {
      const item = items[index];
      if (!item) return 96;
      if (item.kind === "date") return 38;
      const cached = ROW_HEIGHT_CACHE.get(getRowCacheKey(item.key));
      if (cached) return cached;
      const w = viewportWidth.current || (typeof window !== "undefined" ? Math.min(720, window.innerWidth) : 640);
      const lineW = Math.max(200, Math.min(680, w - 48));
      const text = item.message.text;
      const sampleLen = Math.min(text.length, 200);
      let cjk = 0;
      for (let i = 0; i < sampleLen; i++) {
        const c = text.charCodeAt(i);
        if ((c >= 0x2e80 && c <= 0x9fff) || (c >= 0xf900 && c <= 0xfaff) || (c >= 0xff00 && c <= 0xffef)) cjk++;
      }
      const avgPx = 8.2 + (sampleLen > 0 ? (cjk / sampleLen) * 7.2 : 0);
      const cpl = Math.max(12, Math.floor(lineW / avgPx));
      const lines = Math.min(36, Math.max(1, Math.ceil(text.length / cpl)));
      const media = item.message.artifacts.filter((a) => classifyCompanionArtifactPreview(a) === "image").length;
      const columns = media > 4 ? 3 : Math.min(2, media);
      const imageHeight = media
        ? Math.ceil(media / columns) *
          Math.min(320, (Math.min(lineW * 0.75, media === 1 ? 360 : 480) / columns) * 0.75 + 6)
        : 0;
      let extraHeight = 0;
      if (item.message.role === "companion") {
        const width = Math.min(574, lineW * 0.75);
        for (const file of item.message.artifacts) {
          const kind = inlineKind(file);
          if (kind === "video") extraHeight += (width * 9) / 16 + 72;
          if (kind === "mermaid") extraHeight += Math.max(180, width * 0.5) + 44;
        }
      }
      return (
        Math.max(56, Math.min(820, 48 + lines * 22)) +
        imageHeight +
        extraHeight +
        56 * (item.message.artifacts.length - media)
      );
    },
    [getRowCacheKey, items],
  );

  const initialCompanionOffset = useCallback(() => {
    const el = scrollRef.current;
    const curTop = el?.scrollTop ?? 0;
    if (curTop > 0) return curTop;
    if (!atBottomRef.current || items.length === 0) return 0;
    let total = 0;
    for (let i = 0; i < items.length; i++) total += estimateCompanionRow(i);
    const ch = el?.clientHeight || (typeof window !== "undefined" ? Math.max(360, window.innerHeight - 180) : 640);
    return Math.max(0, total - ch);
  }, [estimateCompanionRow, items.length]);

  // On a send from history, the virtual offset still describes the old
  // viewport. Mount the destination rows before measuring the new bottom.
  const extractRange = useCallback<typeof defaultRangeExtractor>(
    (range) => {
      if (!following || range.endIndex + range.overscan >= range.count - 1) return defaultRangeExtractor(range);
      const endIndex = range.count - 1;
      const visible = Math.max(range.endIndex - range.startIndex, range.overscan * 2);
      return defaultRangeExtractor({ ...range, startIndex: Math.max(0, endIndex - visible), endIndex });
    },
    [following],
  );
  const virtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => (tabHidden ? null : scrollRef.current),
    getItemKey,
    observeElementOffset: following ? observeElementOffset : observeReadingOffset,
    measureElement: (el, entry, instance) => {
      const zoom = cssZoomRef.current || 1;
      let h: number;
      if (entry?.borderBoxSize?.[0]) {
        h = entry.borderBoxSize[0].blockSize;
      } else {
        if (!entry) {
          const idx = instance.indexFromElement(el);
          const key = instance.options.getItemKey(idx);
          const cached = instance.itemSizeCache.get(key);
          if (cached !== undefined) return cached;
        }
        const rectH = el.getBoundingClientRect().height / zoom;
        h = rectH > 0 ? rectH : (el as HTMLElement).offsetHeight;
      }
      const rowKey = (el as HTMLElement).dataset?.rowKey;
      if (h > 0 && rowKey) setCachedHeight(getRowCacheKeyRef.current(rowKey), Math.round(h));
      return h;
    },
    estimateSize: estimateCompanionRow,
    initialOffset: initialCompanionOffset,
    scrollMargin,
    overscan: 6,
    rangeExtractor: extractRange,
    anchorTo: following ? "start" : "end",
    scrollEndThreshold: -1,
    scrollToFn,
  });

  virtualizer.shouldAdjustScrollPositionOnItemSizeChange = (item, _delta, instance) => {
    const scroller = scrollRef.current;
    if (!scroller || tabHidden || scroller.clientHeight <= 0 || atBottomRef.current) return false;
    const scrollOffset = instance.scrollOffset ?? 0;
    const isFirstMeasure = !measuredKeysRef.current.keys.has(item.key);
    measuredKeysRef.current.keys.add(item.key);
    return isFirstMeasure ? item.start < scrollOffset : item.end <= scrollOffset + 1;
  };

  // A virtual row can mount many times. Only the first visible live commit
  // may animate, never a history restore or a second mount during streaming.
  useLayoutEffect(() => {
    if (status !== "ready") return;
    const id = companion.companionId;
    const previous = arrival.current?.id === id ? arrival.current.seq : 0;
    arrival.current = { id, seq: Math.max(previous, messages.at(-1)?.seq ?? 0) };
  }, [companion.companionId, status, messages]);

  // Auto-read ONLY newly arrived post-mount final companion answers when autoReadReplies is enabled
  useEffect(() => {
    if (mountHighWaterRef.current.companionId !== companion.companionId) {
      mountHighWaterRef.current = { companionId: companion.companionId, seeded: false, maxSeq: 0 };
    }
    if (!mountHighWaterRef.current.seeded) {
      if (status === "loading") return;
      const initialMax = messages.at(-1)?.seq ?? 0;
      mountHighWaterRef.current = { companionId: companion.companionId, seeded: true, maxSeq: initialMax };
      return;
    }
    if (!voice.autoReadReplies || voice.inQuietHours || messages.length === 0) return;
    const last = messages[messages.length - 1];
    if (!last || last.seq <= mountHighWaterRef.current.maxSeq) return;
    mountHighWaterRef.current.maxSeq = last.seq;
    if (last.role !== "companion" || last.intent !== "answer") return;
    if (autoReadDoneRef.current.has(last.messageId)) return;
    autoReadDoneRef.current.add(last.messageId);
    if (autoReadDoneRef.current.size > 120) {
      const first = autoReadDoneRef.current.values().next().value;
      if (first) autoReadDoneRef.current.delete(first);
    }
    const plain = stripMarkdownForSpeech(last.text);
    if (plain.trim()) void voice.speak(last.messageId, plain);
  }, [companion.companionId, status, messages, voice]);

  // Clean up timers on unmount
  useEffect(
    () => () => {
      if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
    },
    [],
  );

  // Restore persisted per-Companion reading scroll position synchronously before paint on mount / Companion switch
  useLayoutEffect(() => {
    if (restoredAnchorCompanionRef.current === companion.companionId) return;
    if (items.length === 0) return;
    restoredAnchorCompanionRef.current = companion.companionId;
    lastMarkedReadSeqRef.current = companion.lastReadSeq ?? 0;
    lastSeenTailSeqRef.current = messages.at(-1)?.seq ?? 0;
    setUnseenCount(0);
    if (scrollAnchorSeq !== null) return;
    const saved = loadCompanionSavedScrollAnchor(companion.companionId);
    if (saved && !saved.atBottom && saved.seq !== null) {
      const idx = items.findIndex((it) => it.kind === "message" && it.message.seq === saved.seq);
      if (idx >= 0) {
        setFollowing(false);
        virtualizer.scrollToIndex(idx, { align: "center" });
        return;
      }
    }
    setFollowing(true);
  }, [setFollowing, items, companion.lastReadSeq, companion.companionId, scrollAnchorSeq, virtualizer, messages]);

  // Preserve last rendered virtual slice across KeepAliveStage hides so message rows, Markdown
  // trees, and GenUI cards never unmount/remount on Workbench <-> Companion switches (mirrors Thread.tsx).
  const lastValidItemsRef = useRef<VirtualItem[]>([]);
  const lastTotalSizeRef = useRef(0);
  const lastVirtualCompanionIdRef = useRef(companion.companionId);
  if (lastVirtualCompanionIdRef.current !== companion.companionId) {
    lastVirtualCompanionIdRef.current = companion.companionId;
    lastValidItemsRef.current = [];
    lastTotalSizeRef.current = 0;
  }

  const liveVirtualItems = virtualizer.getVirtualItems();
  const liveTotalVirtualSize = virtualizer.getTotalSize();
  if (liveVirtualItems.length > 0 && !tabHidden) {
    lastValidItemsRef.current = liveVirtualItems;
    lastTotalSizeRef.current = liveTotalVirtualSize;
  }
  const vItems =
    liveVirtualItems.length > 0 ? liveVirtualItems : lastValidItemsRef.current.filter((vi) => vi.index < items.length);
  const totalVirtualSize =
    liveVirtualItems.length > 0 ? liveTotalVirtualSize : Math.max(liveTotalVirtualSize, lastTotalSizeRef.current);

  // Match Thread's virtual list. Let mounted rows and the dots flow together
  // while text rewraps, even before ResizeObserver updates the measurements.
  const firstRow = vItems[0];
  const lastRow = vItems.at(-1);
  const before = firstRow ? firstRow.start - scrollMargin : 0;
  const after = lastRow ? Math.max(0, totalVirtualSize - (lastRow.end - scrollMargin)) : totalVirtualSize;
  const fullyMounted = firstRow?.index === 0 && lastRow?.index === items.length - 1;

  // The tail flows in normal layout. Never use a stale estimate as a height
  // floor after a receipt replaces the outbox or a tall row gets shorter.
  const mountedTail = lastRow?.index === items.length - 1;
  const lastViewportHeight = useRef(0);
  const pinCommittedTail = useCallback(
    (growth?: "line" | "outbox" | "reply") => {
      const el = scrollRef.current;
      if (!el || tabHidden || !atBottomRef.current || hasNewer || scrollAnchorSeq !== null || el.clientHeight <= 0)
        return;
      const height = el.clientHeight;
      const folding = height > lastViewportHeight.current && lastViewportHeight.current > 0;
      lastViewportHeight.current = height;
      const bottom = Math.max(0, el.scrollHeight - height);
      const top = el.scrollTop;
      if (bottom - top > 1) {
        const now = Date.now();
        programmaticScrollAtRef.current = now;
        markThreadScrollWrite(el, now);
        el.scrollTop = bottom;
        const inner = innerRef.current;
        if (growth && inner && !isKeyboardAnimating() && !isComposerMorphing() && !prefersReducedMotion()) {
          // The browser can clamp scrollTop partway through clearing a tall
          // editor. Only offset the net displacement since the previous frame.
          const distance = el.scrollTop - Math.max(top, prevScrollTopRef.current);
          const inserted =
            growth === "reply"
              ? listRef.current?.lastElementChild
              : growth === "outbox"
                ? inner.querySelector(".companion-outbox-entry:last-child")
                : null;
          if (distance > 0)
            tailMotion.grow(inner, distance, folding, inserted instanceof HTMLElement ? inserted : null);
        }
      }
      prevScrollTopRef.current = el.scrollTop;
    },
    [hasNewer, scrollAnchorSeq, tabHidden, tailMotion],
  );

  // Measure once after React commits, including same-count streaming edits.
  // ResizeObserver shares the same idempotent write for later media/dock changes.
  const replyPhase = activity === "pending" ? null : activity;
  const showTyping = !!replyPhase && !tabHidden && !hasNewer && !disconnectNoticeVisible && permissions.length === 0;
  const sendOrigin = useRef<DOMRect | null>(null);
  const previousTail = useRef<{
    message: CompanionPublicMessage | undefined;
    pending: string | undefined;
    typing: string | null;
  } | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: these commits can change the rendered tail
  useLayoutEffect(() => {
    const message = messages.at(-1);
    const pending = visibleOutbox.at(-1)?.commandId;
    const prev = previousTail.current;
    let growth: "line" | "outbox" | "reply" | undefined;
    if (prev && pending && pending !== prev.pending) growth = "outbox";
    else if (prev && !pending && message?.role === "companion") {
      if (message.seq > (prev.message?.seq ?? 0)) growth = "reply";
      else if (message.messageId === prev.message?.messageId && message.text !== prev.message.text) growth = "line";
    }
    pinCommittedTail(growth);
    // The new local bubble owns the send. A receipt replaces it at rest.
    if (growth && growth !== "line" && following && !tabHidden && !hasNewer && canAnimateStage()) {
      if (growth === "outbox") {
        const outbox = innerRef.current?.querySelector<HTMLElement>(".companion-outbox-entry:last-child");
        if (outbox) {
          const origin = sendOrigin.current;
          sendOrigin.current = null;
          const bubble = outbox.querySelector<HTMLElement>(".companion-msg-user-bubble");
          if (origin && bubble && !outbox.querySelector(".companion-artifacts-grid")) {
            const rect = bubble.getBoundingClientRect();
            const zoom = cssZoomRef.current || 1;
            // Follow the direction of the draft without sweeping across
            // earlier messages in wide panes or very short conversations.
            const x = Math.max(-64, Math.min(0, (origin.left - rect.left) / zoom));
            const y = Math.max(0, Math.min(24, (origin.top - rect.top) / zoom));
            bubble.style.setProperty("--send-origin", `${x}px ${y}px`);
          }
          outbox.dataset.sending = "true";
        }
      } else if (growth === "reply" && prev?.typing && prev.typing === message?.turnId) {
        // Reuse only the foreground turn's dots, never a background notice.
        const row = listRef.current?.lastElementChild?.querySelector<HTMLElement>("[data-companion-msg-id]");
        if (row?.dataset.companionMsgId === message.messageId) row.dataset.fromTyping = "true";
      }
    }
    previousTail.current =
      following && !tabHidden ? { message, pending, typing: showTyping ? (replyTurnId ?? null) : null } : null;
  }, [
    pinCommittedTail,
    following,
    tabHidden,
    items,
    messages,
    visibleOutbox,
    permissions,
    totalVirtualSize,
    hasNewer,
    replyTurnId,
    showTyping,
  ]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a hidden or replaced transcript must start at rest
  useLayoutEffect(
    () => () => {
      tailMotion.cancel();
      sendOrigin.current = null;
      previousTail.current = null;
      lastViewportHeight.current = 0;
    },
    [companion.companionId, tabHidden, tailMotion],
  );

  const syncScrollEdges = useCallback((el: HTMLDivElement | null) => {
    const wrap = wrapRef.current;
    if (!wrap) return;
    if (!el || el.clientHeight <= 0 || el.scrollHeight <= el.clientHeight + 4) {
      delete wrap.dataset.scrollTop;
      delete wrap.dataset.scrollBottom;
      return;
    }
    if (el.scrollTop > 4) wrap.dataset.scrollTop = "true";
    else delete wrap.dataset.scrollTop;
    if (el.scrollHeight - el.scrollTop - el.clientHeight > 6) wrap.dataset.scrollBottom = "true";
    else delete wrap.dataset.scrollBottom;
  }, []);

  // A restored reading position can fit entirely after a resize or folding
  // a progress message. At scrollTop 0 the browser emits no scroll event.
  const canFitTranscript = fullyMounted && status === "ready" && !hasNewer && scrollAnchorSeq === null;
  // Keep bottom-anchored synchronously when tail images or rich embeds grow.
  useLayoutEffect(() => {
    const inner = innerRef.current;
    const el = scrollRef.current;
    if (!inner || !el || tabHidden || typeof ResizeObserver === "undefined") return;
    syncScrollEdges(el);
    const ro = new ResizeObserver(() => {
      if (canFitTranscript && !atBottomRef.current && el.clientHeight > 0 && el.scrollHeight <= el.clientHeight + 1) {
        setFollowing(true);
      }
      pinCommittedTail();
      syncScrollEdges(el);
    });
    ro.observe(inner);
    ro.observe(el);
    return () => ro.disconnect();
  }, [canFitTranscript, pinCommittedTail, setFollowing, syncScrollEdges, tabHidden]);

  // A final page of requested history is still a baseline, even though hasNewer flips to false.
  const pagingRef = useRef(hasNewer);
  useEffect(() => {
    const wasPaging = pagingRef.current;
    pagingRef.current = hasNewer;
    const tailSeq = messages.at(-1)?.seq ?? 0;
    if (tailSeq <= 0) return;
    if (atBottom && !hasNewer && scrollAnchorSeq === null) {
      setUnseenCount(0);
      lastSeenTailSeqRef.current = Math.max(lastSeenTailSeqRef.current, tailSeq);
      if (
        onMarkRead &&
        !tabHidden &&
        windowForeground &&
        !overlayCovered &&
        tailSeq > Math.max(lastMarkedReadSeqRef.current, companion.lastReadSeq ?? 0)
      ) {
        lastMarkedReadSeqRef.current = tailSeq;
        void onMarkRead(tailSeq);
      }
    } else if (hasNewer || wasPaging || scrollAnchorSeq !== null) {
      lastSeenTailSeqRef.current = Math.max(lastSeenTailSeqRef.current, tailSeq);
    } else if (tailSeq > lastSeenTailSeqRef.current && lastSeenTailSeqRef.current > 0) {
      const newlyArrived = countNewCompanionMessages(messages, lastSeenTailSeqRef.current);
      if (newlyArrived > 0) {
        setUnseenCount((c) => c + newlyArrived);
      }
      lastSeenTailSeqRef.current = tailSeq;
    }
  }, [
    atBottom,
    hasNewer,
    onMarkRead,
    overlayCovered,
    companion.lastReadSeq,
    tabHidden,
    messages,
    scrollAnchorSeq,
    windowForeground,
  ]);

  // Updating a single streamed line must not change every memoized row's
  // navigation callback. Resolve the target against the latest projection.
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const jumpToMessageById = useCallback(
    (messageId: string) => {
      const idx = itemsRef.current.findIndex((it) => it.kind === "message" && it.message.messageId === messageId);
      if (idx < 0) return;
      setFollowing(false);
      virtualizer.scrollToIndex(idx, { align: "center" });
      setHighlightedMsgId(messageId);
      if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
      highlightTimerRef.current = setTimeout(() => setHighlightedMsgId(null), 1800);
    },
    [setFollowing, virtualizer],
  );

  // Navigate once per selected result. Streaming edits must not replay an old search jump.
  const navigatedResult = useRef<string | null>(null);
  useEffect(() => {
    if (!activeSearchMsgId) {
      navigatedResult.current = null;
      return;
    }
    if (activeSearchMsgId === navigatedResult.current) return;
    const idx = items.findIndex((it) => it.kind === "message" && it.message.messageId === activeSearchMsgId);
    if (idx >= 0) {
      navigatedResult.current = activeSearchMsgId;
      setFollowing(false);
      virtualizer.scrollToIndex(idx, { align: "center" });
    }
  }, [activeSearchMsgId, items, setFollowing, virtualizer]);

  // Honor scrollAnchorSeq jump requests
  useEffect(() => {
    if (scrollAnchorSeq === null || items.length === 0) return;
    const idx = items.findIndex((it) => it.kind === "message" && it.message.seq === scrollAnchorSeq);
    if (idx >= 0) {
      const found = items[idx];
      const targetMsgId = found?.kind === "message" ? found.message.messageId : null;
      setFollowing(false);
      virtualizer.scrollToIndex(idx, { align: "center" });
      if (targetMsgId) {
        setHighlightedMsgId(targetMsgId);
        if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
        highlightTimerRef.current = setTimeout(() => setHighlightedMsgId(null), 1800);
      }
      setScrollAnchorSeq(null);
    }
  }, [items, scrollAnchorSeq, setScrollAnchorSeq, setFollowing, virtualizer]);

  const pendingScrollAnchorRef = useRef<{ companionId: string; anchor: CompanionSavedScrollAnchor } | null>(null);
  const scrollAnchorTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const flushPendingScrollAnchor = useCallback(() => {
    if (scrollAnchorTimerRef.current) {
      clearTimeout(scrollAnchorTimerRef.current);
      scrollAnchorTimerRef.current = null;
    }
    const pending = pendingScrollAnchorRef.current;
    if (!pending) return;
    pendingScrollAnchorRef.current = null;
    saveCompanionScrollAnchor(pending.companionId, pending.anchor);
  }, []);

  useEffect(() => {
    if (tabHidden) flushPendingScrollAnchor();
  }, [flushPendingScrollAnchor, tabHidden]);

  useEffect(() => {
    const onHide = () => flushPendingScrollAnchor();
    window.addEventListener("pagehide", onHide);
    return () => {
      window.removeEventListener("pagehide", onHide);
      flushPendingScrollAnchor();
    };
  }, [flushPendingScrollAnchor]);

  const scrollAnchorCompanionIdRef = useRef(companion.companionId);
  if (scrollAnchorCompanionIdRef.current !== companion.companionId) {
    scrollAnchorCompanionIdRef.current = companion.companionId;
    flushPendingScrollAnchor();
  }

  const triggerLoadOlder = useCallback(
    async (manual = false) => {
      if (loadingOlder || loadingOlderInFlightRef.current || !hasOlder) return;
      loadingOlderInFlightRef.current = true;
      try {
        await loadOlder();
        if (!manual) lastAutoOlderAtRef.current = Date.now();
      } finally {
        loadingOlderInFlightRef.current = false;
      }
    },
    [hasOlder, loadOlder, loadingOlder],
  );

  const triggerLoadNewer = useCallback(
    async (manual = false) => {
      if (loadingNewer || loadingNewerInFlightRef.current || !hasNewer) return;
      loadingNewerInFlightRef.current = true;
      try {
        await loadNewer();
        if (!manual) lastAutoNewerAtRef.current = Date.now();
      } finally {
        loadingNewerInFlightRef.current = false;
      }
    },
    [hasNewer, loadNewer, loadingNewer],
  );

  useEffect(() => {
    const el = scrollRef.current;
    if (!el || tabHidden) return;
    const release = () => {
      if (!atBottomRef.current || el.scrollTop <= 0) return;
      // Hand the current visual position to native scrolling before releasing
      // the offset, otherwise the first upward gesture would move backwards.
      if (tailMotion.offset > 0) el.scrollTop -= tailMotion.offset;
      setFollowing(false);
    };
    const onWheel = (event: WheelEvent) => {
      if (event.deltaY < 0 && !event.ctrlKey) release();
    };
    el.addEventListener("wheel", onWheel, { passive: true });
    const stopTouch = observeThreadTouch(el, {
      dismissKeyboard: () => api.ui.getState().prefs.scrollDismissKeyboard,
      onUp: release,
    });
    return () => {
      stopTouch();
      el.removeEventListener("wheel", onWheel);
    };
  }, [api.ui, setFollowing, tabHidden, tailMotion]);

  const handleScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const curSh = el.scrollHeight;
    const curTop = el.scrollTop;
    const scrollDelta = curTop - prevScrollTopRef.current;
    prevScrollTopRef.current = curTop;
    const maxTop = Math.max(0, curSh - el.clientHeight);
    const distFromBottom = curSh - curTop - el.clientHeight;
    const kbWriteAt = Number(el.dataset.kbScrollWriteAt || 0);
    const now = Date.now();
    const isProgrammatic = now - programmaticScrollAtRef.current <= 120 || (kbWriteAt > 0 && now - kbWriteAt <= 160);
    // A resize can open a gap without any reading gesture. Only upward travel
    // detaches a follower. Returning to the real tail resumes following.
    const nearBottom =
      !hasNewer &&
      (distFromBottom <= 2 ||
        (atBottomRef.current &&
          scrollDelta >= -0.5 &&
          (distFromBottom <= 24 || (scrollDelta <= 0.5 && curTop > 0 && isProgrammatic))));
    setFollowing(nearBottom);
    if (nearBottom) setUnseenCount(0);
    syncScrollEdges(el);

    // Debounce localStorage scroll anchor writes so scrolling never blocks frames on synchronous I/O.
    const vList = virtualizer.getVirtualItems();
    const midVirtual = vList[Math.floor(vList.length / 2)];
    const midItem = midVirtual ? itemsRef.current[midVirtual.index] : null;
    const anchorSeq = midItem?.kind === "message" ? midItem.message.seq : null;
    pendingScrollAnchorRef.current = {
      companionId: companion.companionId,
      anchor: {
        seq: nearBottom ? null : anchorSeq,
        atBottom: nearBottom,
        updatedAt: now,
      },
    };
    if (!scrollAnchorTimerRef.current) {
      scrollAnchorTimerRef.current = setTimeout(flushPendingScrollAnchor, 250);
    }

    if (isProgrammatic || el.clientHeight <= 0 || maxTop <= 4) return;
    const edgePx = Math.min(
      Math.min(300, Math.max(140, Math.round(el.clientHeight * 0.28))),
      Math.max(48, Math.round(maxTop * 0.45)),
    );
    if (
      scrollDelta < -0.5 &&
      curTop <= edgePx &&
      hasOlder &&
      !loadingOlder &&
      now - lastAutoOlderAtRef.current >= 380
    ) {
      void triggerLoadOlder(false);
    } else if (
      scrollDelta > 0.5 &&
      distFromBottom <= edgePx &&
      hasNewer &&
      !loadingNewer &&
      now - lastAutoNewerAtRef.current >= 380
    ) {
      void triggerLoadNewer(false);
    }
  }, [
    flushPendingScrollAnchor,
    setFollowing,
    hasNewer,
    hasOlder,
    loadingNewer,
    loadingOlder,
    companion.companionId,
    syncScrollEdges,
    triggerLoadNewer,
    triggerLoadOlder,
    virtualizer,
  ]);

  const followLatest = useCallback(() => {
    if (scrollAnchorSeq !== null) setScrollAnchorSeq(null);
    setFollowing(true);
    if (hasNewer) void reload(true);
  }, [hasNewer, reload, scrollAnchorSeq, setFollowing, setScrollAnchorSeq]);

  useLayoutEffect(() => {
    onRegisterFollowOnSend?.(() => {
      const editor = scrollRef.current
        ?.closest(".companion-talk-stage")
        ?.querySelector<HTMLElement>('.companion-composer [contenteditable="true"]');
      sendOrigin.current =
        editor && canAnimateStage() && !isKeyboardAnimating() ? editor.getBoundingClientRect() : null;
      followLatest();
    });
    return () => onRegisterFollowOnSend?.(null);
  }, [followLatest, onRegisterFollowOnSend]);

  useEffect(
    () =>
      subscribeKeyboardAnimating((moving) => {
        if (moving) tailMotion.cancel();
        else pinCommittedTail();
      }),
    [pinCommittedTail, tailMotion],
  );

  const measureEl = virtualizer.measureElement;

  const handleOpenImage = useCallback(
    (item: LightboxImageItem) => {
      lightbox?.open([item], 0);
    },
    [lightbox],
  );

  const handleMarkdownLink = useCallback(
    (href: string, msgArtifacts: readonly CompanionArtifact[]) => {
      const trimmed = href.trim();
      const allConversationArtifacts = getAllConversationArtifacts();
      const matchArtifact = (needle: string): CompanionArtifact | undefined => {
        const clean = needle
          .replace(/^\.\//, "")
          .replace(/^artifacts\//, "")
          .trim()
          .toLowerCase();
        if (!clean) return undefined;
        return (
          msgArtifacts.find((a) => a.name.toLowerCase() === clean || a.artifactId.toLowerCase() === clean) ??
          allConversationArtifacts.find((a) => a.name.toLowerCase() === clean || a.artifactId.toLowerCase() === clean)
        );
      };
      if (/^artifact:/i.test(trimmed)) {
        const found = matchArtifact(trimmed.slice("artifact:".length));
        if (found) {
          setPreviewArtifact(found);
          return;
        }
      }
      if (isSafeRamulusHref(trimmed)) {
        if (
          openRamulusUri(api, trimmed, {
            artifacts: [...msgArtifacts, ...allConversationArtifacts],
            onPreviewArtifact: (art) => setPreviewArtifact(art),
          })
        ) {
          return;
        }
      }
      if (!/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) {
        const found = matchArtifact(trimmed);
        if (found) {
          setPreviewArtifact(found);
          return;
        }
        openFile(trimmed, { companionId: companion.companionId });
        return;
      }
      openWebLink(api, trimmed);
    },
    [api, companion.companionId, getAllConversationArtifacts, openFile],
  );

  const handleOpenCompanionFile = useCallback(
    (path: string, line?: number, opts?: { endLine?: number | undefined; workspaceId?: string | undefined }) => {
      openFile(path, {
        companionId: companion.companionId,
        ...(line !== undefined ? { line } : {}),
        ...(opts?.endLine !== undefined ? { endLine: opts.endLine } : {}),
        ...(opts?.workspaceId ? { workspaceId: opts.workspaceId } : {}),
      });
    },
    [openFile, companion.companionId],
  );
  const handlePendingLink = useCallback((href: string) => handleMarkdownLink(href, []), [handleMarkdownLink]);
  const handleClipboardCopy = useCallback((txt: string) => void writeClipboardText(txt), []);
  const handleExpandRefs = useCallback((messageId: string) => {
    setExpandedRefs((prev) => ({ ...prev, [messageId]: true }));
  }, []);
  const handleToggleRawUserMsg = useCallback((messageId: string) => {
    setRawUserMsgIds((prev) => ({ ...prev, [messageId]: !prev[messageId] }));
  }, []);
  const handlePeekRun = useCallback(
    (turnId: string | null) => {
      if (turnId) peekRun(turnId, companion.companionId);
    },
    [peekRun, companion.companionId],
  );
  const handleOpenMessageRef = useCallback(
    (ref: CompanionMessageRef) => {
      openCompanionMessageRef(api, ref, api.host);
    },
    [api],
  );

  const openMessageContextMenu = useCallback(
    (e: ReactMouseEvent<HTMLElement>, msg: CompanionPublicMessage, linkedTurn: CompanionTurn | null) => {
      if (e.shiftKey || isTouchContextMenu(e.nativeEvent)) return;
      const target = e.target as Element;
      if (target.closest("a,input,textarea")) return;
      e.preventDefault();
      const selText = window.getSelection()?.toString().trim() ?? "";
      const parsed = parseQuotedMessage(msg.text);
      const cleanBody = parsed.body || msg.text;
      const authorName = msg.role === "user" ? t("companion.stream.you") : companion.name;
      const menuItems: MenuItem[] = [];

      if (selText) {
        menuItems.push({
          label: t("companion.stream.copySelection"),
          icon: "copy",
          run: () => void writeClipboardText(selText),
        });
        if (onQuoteReply) {
          menuItems.push({
            label: t("companion.stream.quoteSelection"),
            icon: "reply",
            run: () =>
              onQuoteReply({
                messageId: msg.messageId,
                author: authorName,
                excerpt: buildQuoteExcerpt(selText),
              }),
          });
        }
        menuItems.push({ sep: true });
      }

      menuItems.push({
        label: t("common.copy"),
        icon: "copy",
        run: () => handleCopyMessage(msg),
      });

      if (onQuoteReply) {
        menuItems.push({
          label: t("companion.stream.quoteReply"),
          icon: "reply",
          run: () =>
            onQuoteReply({
              messageId: msg.messageId,
              author: authorName,
              excerpt: buildQuoteExcerpt(cleanBody || msg.artifacts[0]?.name || ""),
            }),
        });
      }

      if (msg.role === "user") {
        menuItems.push({
          label: t("companion.stream.editInComposer"),
          icon: "edit",
          run: () => onUsePrompt(cleanBody),
        });
        if (linkedTurn?.status === "queued" && onWithdrawQueued) {
          menuItems.push({
            label: t("companion.stream.withdrawQueued"),
            icon: "undo",
            run: () => void onWithdrawQueued(linkedTurn.turnId, cleanBody),
          });
        }
      }

      if (msg.turnId) {
        menuItems.push({ sep: true });
        menuItems.push({
          label: t(turnActionKey(linkedTurn?.status)),
          icon: "inspect",
          run: () => peekRun(msg.turnId, companion.companionId),
        });
      }

      if (msg.role === "companion" && voice.ttsEnabled) {
        const isSpeaking = voice.speakingMessageId === msg.messageId;
        menuItems.push({
          label: isSpeaking ? t("companion.voice.stop") : t("companion.voice.play"),
          icon: isSpeaking ? "mute" : "volume",
          run: () => {
            if (isSpeaking) voice.stopSpeaking();
            else void voice.speak(msg.messageId, stripMarkdownForSpeech(cleanBody));
          },
        });
      }

      api.overlays.menu(e.currentTarget, menuItems, { point: { x: e.clientX, y: e.clientY } });
    },
    [
      api.overlays,
      handleCopyMessage,
      onQuoteReply,
      onUsePrompt,
      onWithdrawQueued,
      peekRun,
      companion.name,
      companion.companionId,
      t,
      voice,
    ],
  );

  const handlePickChoice = useCallback(
    async (msg: CompanionPublicMessage, choiceId: string) => {
      const key = `${msg.messageId}:${choiceId}`;
      setAnsweringChoice(key);
      try {
        await onAnswerChoice(msg.messageId, choiceId);
      } finally {
        setAnsweringChoice(null);
      }
    },
    [onAnswerChoice],
  );

  const toggleTouchMeta = useCallback((messageId: string) => {
    setRevealedTouchId((cur) => (cur === messageId ? null : messageId));
  }, []);

  const replyKey = useMemo(
    () => (replyTurnId ? companionReplyKey(replyTurnId, messages) : null),
    [replyTurnId, messages],
  );
  const tail = messages.at(-1);
  const firstPending = visibleOutbox[0];
  const showPendingDay =
    firstPending && !hasNewer && (!tail || dayKey(firstPending.createdAt) !== dayKey(tail.createdAt));
  const joinPending = Boolean(
    firstPending && !hasNewer && !showPendingDay && tail?.role === "user" && !messageHasAttachments(tail),
  );
  const continuing = tail?.messageId === replyKey && visibleOutbox.length === 0;
  const palette = resolveCompanionPalette(companion.appearance);
  const bubbleTone = useMemo(() => resolveCompanionBubbleTone(palette), [palette]);
  const isEmpty =
    messages.length === 0 &&
    visibleOutbox.length === 0 &&
    status !== "loading" &&
    !activity &&
    permissions.length === 0;
  const opening = isEmpty ? companionOpening(locale, companion.name, greeting, tone) : null;

  useLayoutEffect(() => {
    if (isEmpty) {
      syncScrollEdges(null);
    } else {
      syncScrollEdges(scrollRef.current);
    }
  }, [isEmpty, syncScrollEdges]);

  const handleCompanionSelectionAddToChat = useCallback(
    (quote: ThreadSelectionQuote, note?: string) => {
      const targetKey = `companion-main:${companion.companionId}`;
      const mat = buildQuoteSnippetMaterial({
        surface: "companion",
        quote,
        note,
        fallbackName: t("sel.snippet.companionQuote"),
      });
      const res = attachQuoteToTarget(api, targetKey, mat);
      api.overlays.toast(
        res.updatedNote
          ? t("sel.annotateUpdatedToast", { loc: t("sel.snippet.companionQuote") })
          : note?.trim()
            ? t("sel.annotateAddedChatToast")
            : t("sel.quoteAddedToast"),
        { kind: "ok", ms: 2200 },
      );
    },
    [api, companion.companionId, t],
  );

  return (
    <div
      ref={wrapRef}
      className={`companion-stream-wrap${backdrop.preset !== "none" ? " has-backdrop" : ""}${isEmpty ? " is-empty" : ""}`}
      data-backdrop={backdrop.preset}
      style={
        {
          "--companion-tint": palette.coat,
          "--companion-tint-2": palette.accent,
          ...(bubbleTone
            ? {
                "--companion-bubble-light-bg": bubbleTone.light.bg,
                "--companion-bubble-light-ink": bubbleTone.light.ink,
                "--companion-bubble-light-border": bubbleTone.light.border,
                "--companion-bubble-light-accent": bubbleTone.light.accent,
                "--companion-bubble-dark-bg": bubbleTone.dark.bg,
                "--companion-bubble-dark-ink": bubbleTone.dark.ink,
                "--companion-bubble-dark-border": bubbleTone.dark.border,
                "--companion-bubble-dark-accent": bubbleTone.dark.accent,
              }
            : {}),
          "--companion-bg-opacity": backdrop.style.opacity,
          "--companion-bg-blur": `${backdrop.style.blur}px`,
        } as CSSProperties
      }
    >
      {!stageHandlesBackdrop && backdrop.preset !== "none" ? (
        <div
          className="companion-backdrop-layer"
          data-preset={backdrop.preset}
          aria-hidden="true"
          style={
            backdrop.preset === "custom" && backdrop.customUrl
              ? { backgroundImage: `url("${backdrop.customUrl}")` }
              : undefined
          }
        />
      ) : null}
      {disconnectNoticeVisible ? (
        <div className="companion-reconnect-banner" role="status">
          <span className="companion-reconnect-banner-left">
            <Icon name="reload" cls="xs" />
            <span>{t("companion.reconnect.notice")}</span>
          </span>
          <button type="button" className="btn sm" onClick={() => void reload(true)}>
            {t("common.retry")}
          </button>
        </div>
      ) : null}

      {error ? (
        <div className="companion-reconnect-banner" role="alert">
          <span className="companion-reconnect-banner-left">
            <Icon name="info" cls="xs" />
            <span>{error}</span>
          </span>
          <button type="button" className="btn sm" onClick={() => void reload(true)}>
            {t("common.retry")}
          </button>
        </div>
      ) : null}

      <div
        ref={scrollRef}
        className={`companion-stream-scroll${isEmpty ? " is-empty" : ""}`}
        data-shell-swipe={mobileHeader ? "reading" : undefined}
        data-pin={following ? "latest" : "reading"}
        onScroll={handleScroll}
      >
        <div ref={innerRef} className={`companion-stream-inner${isEmpty ? " is-empty" : ""}`}>
          {hasOlder ? (
            <div className="companion-stream-pager" data-state={showOlderLoading ? "loading" : "idle"}>
              <div className="companion-stream-pager-rail">
                <button
                  type="button"
                  className="companion-stream-pager-pill"
                  disabled={loadingOlder}
                  aria-busy={loadingOlder || undefined}
                  aria-label={showOlderLoading ? t("conv.loading") : undefined}
                  onClick={() => void triggerLoadOlder(true)}
                >
                  <Icon name="arrowUp" cls="xs" />
                  <span>{t("companion.stream.loadOlder")}</span>
                  {showOlderLoading ? <LoadingDots className="companion-stream-dots" /> : null}
                </button>
              </div>
            </div>
          ) : null}

          {isEmpty ? (
            <section
              className="companion-empty-chat"
              aria-label={companion.name}
              style={{ "--companion-tint": palette.coat, "--companion-tint-2": palette.accent } as CSSProperties}
            >
              {!mobileHeader ? <EmptyPortrait companion={companion} turns={turns} /> : null}
              <div className="companion-empty-copy">
                {!mobileHeader ? <h2 className="companion-empty-name">{companion.name}</h2> : null}
                <p className="companion-empty-greeting">
                  {opening?.greeting || t("companion.hello", { name: companion.name })}
                </p>
                {opening?.tone ? <span className="companion-empty-tone">{opening.tone}</span> : null}
              </div>
            </section>
          ) : null}

          {items.length > 0 ? (
            <div
              ref={listRef}
              style={{
                minHeight: mountedTail ? undefined : totalVirtualSize,
                paddingTop: Math.max(0, before),
                paddingBottom: after,
              }}
            >
              {vItems.map((vItem) => {
                const item = items[vItem.index];
                if (!item) return null;

                if (item.kind === "date") {
                  return (
                    <div
                      key={item.key}
                      data-index={vItem.index}
                      data-row-key={item.key}
                      ref={measureEl}
                      className="companion-vrow is-date"
                      style={vItem === firstRow && before < 0 ? { marginTop: before } : undefined}
                    >
                      <div className="companion-date-marker" aria-hidden="true">
                        {formatDayDivider(item.at, locale, t)}
                      </div>
                    </div>
                  );
                }

                const { message: msg, groupPrev, groupNext } = item;
                const linkedTurn = msg.turnId ? (turnsById.get(msg.turnId) ?? null) : null;
                const originMsg = linkedTurn?.originMessageId
                  ? (messagesById.get(linkedTurn.originMessageId) ?? null)
                  : null;
                const answeringChoiceId =
                  answeringChoice && answeringChoice.startsWith(`${msg.messageId}:`)
                    ? answeringChoice.slice(msg.messageId.length + 1)
                    : null;

                const isFresh =
                  following &&
                  !tabHidden &&
                  arrival.current?.id === companion.companionId &&
                  msg.seq > arrival.current.seq;
                const linkedDelegations =
                  linkedDelegationsByMessageId.get(msg.messageId)?.value ?? EMPTY_LINKED_DELEGATIONS;
                return (
                  <CompanionMessageRow
                    key={item.key}
                    index={vItem.index}
                    rowKey={item.key}
                    topCorrection={vItem === firstRow && before < 0 ? before : 0}
                    measureEl={measureEl}
                    msg={msg}
                    companionId={companion.companionId}
                    companionName={companion.name}
                    companionWorkspacePath={companion.workspacePath}
                    groupPrev={groupPrev}
                    groupNext={groupNext || (joinPending && msg === tail)}
                    isFreshArrival={isFresh}
                    linkedDelegations={linkedDelegations}
                    workerCards={workersByMessageId
                      .get(msg.messageId)
                      ?.map((worker) => (
                        <CompanionWorkerCard
                          key={worker.workerId}
                          companion={companion}
                          worker={worker}
                          onSend={sendWorker}
                          onStop={stopWorker}
                        />
                      ))}
                    delegationTargets={delegationTargets}
                    companionHostId={companion.hostId}
                    resolvedSourceLabel={
                      msg.sourceLabel ? (triggersById.get(msg.sourceLabel)?.title ?? msg.sourceLabel) : null
                    }
                    onReplyDelegation={replyDelegation}
                    isRefsOpen={Boolean(expandedRefs[msg.messageId])}
                    isRawUserMsg={Boolean(rawUserMsgIds[msg.messageId])}
                    isCopied={copiedMsgId === msg.messageId}
                    isRevealed={revealedTouchId === msg.messageId}
                    isHighlighted={highlightedMsgId === msg.messageId}
                    isSearchHit={searchMatchSet.has(msg.messageId)}
                    isSearchCurrent={activeSearchMsgId === msg.messageId}
                    answeringChoiceId={answeringChoiceId}
                    linkedTurn={linkedTurn}
                    originMsg={originMsg}
                    ttsEnabled={voice.ttsEnabled}
                    isSpeaking={voice.speakingMessageId === msg.messageId}
                    onSpeak={voice.speak}
                    onStopSpeaking={voice.stopSpeaking}
                    onToggleTouchMeta={toggleTouchMeta}
                    onContextMenu={openMessageContextMenu}
                    onOpenImage={handleOpenImage}
                    onPreviewArtifact={setPreviewArtifact}
                    onJumpToMessage={jumpToMessageById}
                    onReadProgress={readProgress}
                    onMarkdownLink={handleMarkdownLink}
                    onOpenCompanionFile={handleOpenCompanionFile}
                    onClipboardCopy={handleClipboardCopy}
                    onExpandRefs={handleExpandRefs}
                    onToggleRawUserMsg={handleToggleRawUserMsg}
                    onCopyMessage={handleCopyMessage}
                    onPickChoice={handlePickChoice}
                    onPeekRun={handlePeekRun}
                    onOpenMessageRef={handleOpenMessageRef}
                    onQuoteReply={onQuoteReply}
                    onUsePrompt={onUsePrompt}
                    onRetryTurn={onRetryTurn}
                    onCheckTurn={onCheckTurn}
                    onWithdrawQueued={onWithdrawQueued}
                    onOpenProviders={onOpenProviders}
                    onOpenSettings={onOpenSettings}
                  />
                );
              })}
            </div>
          ) : null}

          {hasNewer ? (
            <div className="companion-stream-pager" data-state={showNewerLoading ? "loading" : "idle"}>
              <div className="companion-stream-pager-rail">
                <button
                  type="button"
                  className="companion-stream-pager-pill"
                  disabled={loadingNewer}
                  aria-busy={loadingNewer || undefined}
                  aria-label={showNewerLoading ? t("conv.loading") : undefined}
                  onClick={() => void triggerLoadNewer(true)}
                >
                  <Icon name="arrowDown" cls="xs" />
                  <span>{t("companion.stream.loadNewer")}</span>
                  {showNewerLoading ? <LoadingDots className="companion-stream-dots" /> : null}
                </button>
              </div>
            </div>
          ) : null}

          {visibleOutbox.length > 0 ? (
            <div className="companion-outbox-list" aria-live="polite">
              {showPendingDay && (
                <div className="companion-vrow is-date">
                  <div className="companion-date-marker" aria-hidden="true">
                    {formatDayDivider(firstPending.createdAt, locale, t)}
                  </div>
                </div>
              )}
              {visibleOutbox.map((item, index) => {
                const groupPrev = index > 0 || joinPending;
                const groupNext = index < visibleOutbox.length - 1;
                const payloadText =
                  typeof item.payload.text === "string"
                    ? item.payload.text
                    : typeof item.payload.choiceId === "string"
                      ? item.payload.choiceId
                      : "...";
                const needsRecovery = item.status === "unconfirmed" || item.status === "rejected";

                return (
                  <article
                    key={item.commandId}
                    className="companion-msg is-user companion-outbox-entry"
                    data-group-prev={groupPrev || undefined}
                    data-group-next={groupNext || undefined}
                    data-state={item.status}
                    aria-busy={item.status === "sending" || undefined}
                  >
                    {item.files?.length ? (
                      <div className="companion-artifacts-grid is-user">
                        {item.files.map((file, index) => {
                          const key = `${item.commandId}:${index}`;
                          return (
                            <PendingAttachment
                              key={key}
                              file={file}
                              companionId={companion.companionId}
                              previewKey={key}
                            />
                          );
                        })}
                      </div>
                    ) : Array.isArray(item.payload.attachments) ? (
                      item.payload.attachments.map((att) => (
                        <span key={att.id} className="companion-artifact-file ell">
                          {att.name}
                        </span>
                      ))
                    ) : null}
                    {payloadText ? (
                      <div className="companion-msg-row is-user">
                        <div className="companion-msg-side-tools is-user">
                          <span className="companion-msg-hover-time">{formatShortTime(item.createdAt, locale)}</span>
                        </div>
                        <div
                          className="companion-msg-user-bubble is-pending"
                          data-group-prev={groupPrev || undefined}
                          data-group-next={groupNext || undefined}
                          data-state={item.status}
                        >
                          <UserMessageContent
                            text={payloadText}
                            workspaceId={companionFsWorkspaceId(companion.companionId)}
                            workspacePath={companion.workspacePath}
                            onOpenFile={handleOpenCompanionFile}
                            onLink={handlePendingLink}
                            onCopy={handleClipboardCopy}
                          />
                        </div>
                      </div>
                    ) : null}
                    {needsRecovery ? (
                      <div className="companion-outbox-recovery" data-state={item.status} role="status">
                        <div className="companion-outbox-recovery-copy">
                          <Icon name="info" cls="xs" />
                          <b>{t(`companion.outbox.${item.status}`)}</b>
                          {item.errorMessage ? <span className="ell">{item.errorMessage}</span> : null}
                        </div>
                        <div className="companion-outbox-recovery-acts">
                          {item.status === "unconfirmed" ? (
                            <button
                              type="button"
                              className="btn xs"
                              onClick={() => void onReconcileOutbox(item.commandId)}
                            >
                              {t("companion.outbox.reconcile")}
                            </button>
                          ) : null}
                          {item.canExplicitRetry ||
                          (item.commandType === "companion.send" &&
                            item.status === "rejected" &&
                            item.errorCode !== "outcome_unknown") ? (
                            <button
                              type="button"
                              className="btn xs primary"
                              onClick={() => void onRetryOutbox(item.commandId)}
                            >
                              {t("companion.outbox.retry")}
                            </button>
                          ) : null}
                          <button
                            type="button"
                            className="btn xs ghost"
                            onClick={() => void onDismissOutbox(item.commandId)}
                          >
                            {t("companion.outbox.dismiss")}
                          </button>
                        </div>
                      </div>
                    ) : item.status === "queued_offline" ? (
                      <div className="companion-msg-delivered is-outbox" data-state={item.status}>
                        <Icon name="clock" cls="xs" />
                        <span>{t("companion.outbox.queued_offline")}</span>
                      </div>
                    ) : null}
                  </article>
                );
              })}
            </div>
          ) : null}

          {showTyping ? (
            <div
              className="companion-reply-status"
              role="status"
              aria-atomic="true"
              data-continuing={continuing || undefined}
            >
              <CompanionTypingBubble
                key={replyKey}
                phase={continuing && tail?.intent === "answer" ? null : replyPhase}
              />
            </div>
          ) : null}

          {permissions.length > 0 && onAnswerPermission ? (
            <div className="companion-perm-stack" aria-live="polite">
              {permissions.map((perm) => (
                <CompanionPermissionCard
                  key={perm.requestId}
                  permission={perm}
                  onAnswer={onAnswerPermission}
                  onUpgradeAndApprove={onUpgradePermissionAndApprove}
                />
              ))}
            </div>
          ) : null}
        </div>
      </div>

      <JumpToLatest
        visible={!atBottom || hasNewer}
        executing={!tabHidden && !!replyPhase}
        attention={permissions.length > 0}
        unseen={unseenCount}
        onJump={followLatest}
      />

      <ThreadSelectionBar
        containerRef={wrapRef}
        scrollRef={scrollRef}
        surface="companion"
        disabled={isEmpty}
        onAddToChat={handleCompanionSelectionAddToChat}
      />

      <CompanionArtifactPreviewModal
        companionId={companion.companionId}
        artifact={previewArtifact}
        onClose={() => setPreviewArtifact(null)}
        onJumpToMessage={jumpToMessageById}
      />
    </div>
  );
});

interface CompanionMessageRowProps {
  index: number;
  rowKey: string;
  topCorrection: number;
  measureEl: (el: Element | null) => void;
  msg: CompanionPublicMessage;
  companionId: string;
  companionName: string;
  companionWorkspacePath: string;
  groupPrev: boolean;
  groupNext: boolean;
  isFreshArrival: boolean;
  workerCards?: ReactNode;
  linkedDelegations?: readonly import("@ramulus/core").CompanionDelegation[] | undefined;
  delegationTargets?: readonly import("./use-companion.ts").CompanionDelegationTarget[] | undefined;
  companionHostId: string;
  resolvedSourceLabel?: string | null | undefined;
  onReplyDelegation?: ((delegationId: string, text: string) => Promise<unknown>) | undefined;
  isRefsOpen: boolean;
  isRawUserMsg: boolean;
  isCopied: boolean;
  isRevealed: boolean;
  isHighlighted: boolean;
  isSearchHit: boolean;
  isSearchCurrent: boolean;
  answeringChoiceId: string | null;
  linkedTurn: CompanionTurn | null;
  originMsg: CompanionPublicMessage | null;
  ttsEnabled: boolean;
  isSpeaking: boolean;
  onSpeak: (messageId: string, text: string) => Promise<void> | void;
  onStopSpeaking: () => void;
  onToggleTouchMeta: (messageId: string) => void;
  onContextMenu: (
    e: ReactMouseEvent<HTMLElement>,
    msg: CompanionPublicMessage,
    linkedTurn: CompanionTurn | null,
  ) => void;
  onOpenImage: (item: LightboxImageItem) => void;
  onPreviewArtifact: (art: CompanionArtifact) => void;
  onJumpToMessage: (messageId: string) => void;
  onReadProgress: () => void;
  onMarkdownLink: (href: string, artifacts: readonly CompanionArtifact[]) => void;
  onOpenCompanionFile: (
    path: string,
    line?: number,
    opts?: { endLine?: number | undefined; workspaceId?: string | undefined },
  ) => void;
  onClipboardCopy: (txt: string) => void;
  onExpandRefs: (messageId: string) => void;
  onToggleRawUserMsg: (messageId: string) => void;
  onCopyMessage: (msg: CompanionPublicMessage) => void;
  onPickChoice: (msg: CompanionPublicMessage, choiceId: string) => Promise<void>;
  onPeekRun: (turnId: string | null) => void;
  onOpenMessageRef: (ref: CompanionMessageRef) => void;
  onQuoteReply?: ((quote: CompanionReplyQuote) => void) | undefined;
  onUsePrompt: (text: string) => void;
  onRetryTurn?: ((turnId: string) => Promise<unknown>) | undefined;
  onCheckTurn?: ((turnId: string) => Promise<unknown>) | undefined;
  onWithdrawQueued?: ((turnId: string, restoreText: string) => Promise<unknown>) | undefined;
  onOpenProviders?: (() => void) | undefined;
  onOpenSettings?: (() => void) | undefined;
}

const CompanionMessageRow = memo(function CompanionMessageRow({
  index,
  rowKey,
  topCorrection,
  measureEl,
  msg,
  companionId,
  companionName,
  companionWorkspacePath,
  groupPrev,
  groupNext,
  isFreshArrival,
  workerCards,
  linkedDelegations = [],
  delegationTargets,
  companionHostId,
  resolvedSourceLabel = null,
  onReplyDelegation,
  isRefsOpen,
  isRawUserMsg,
  isCopied,
  isRevealed,
  isHighlighted,
  isSearchHit,
  isSearchCurrent,
  answeringChoiceId,
  linkedTurn,
  originMsg,
  ttsEnabled,
  isSpeaking,
  onSpeak,
  onStopSpeaking,
  onToggleTouchMeta,
  onContextMenu,
  onOpenImage,
  onPreviewArtifact,
  onJumpToMessage,
  onReadProgress,
  onMarkdownLink,
  onOpenCompanionFile,
  onClipboardCopy,
  onExpandRefs,
  onToggleRawUserMsg,
  onCopyMessage,
  onPickChoice,
  onPeekRun,
  onOpenMessageRef,
  onQuoteReply,
  onUsePrompt,
  onRetryTurn,
  onCheckTurn,
  onWithdrawQueued,
  onOpenProviders,
  onOpenSettings,
}: CompanionMessageRowProps) {
  const api = useShell();
  const t = useT();
  const locale = useLocale();
  const tap = useMessageTap(() => onToggleTouchMeta(msg.messageId));
  const onPointerUp = (event: PointerEvent<HTMLElement>) => {
    if (event.pointerType === "touch") tap.onRelease(event);
  };

  const handleLink = useCallback(
    (href: string) => onMarkdownLink(href, msg.artifacts),
    [msg.artifacts, onMarkdownLink],
  );

  const anyChoicePicked = msg.choices.some((c) => c.chosen);
  const hasPendingChoice = msg.choices.length > 0 && !anyChoicePicked;
  const intent = msg.intent ?? "answer";
  const visibleRefs =
    isRefsOpen || msg.refs.length <= VISIBLE_REF_LIMIT ? msg.refs : msg.refs.slice(0, VISIBLE_REF_LIMIT);
  const hiddenRefCount = Math.max(0, msg.refs.length - visibleRefs.length);

  const traceAction = t(turnActionKey(linkedTurn?.status));
  const traceSummaryParts: string[] = [];
  if (msg.execSummary?.toolCount) {
    traceSummaryParts.push(t("companion.exec.tools", { n: msg.execSummary.toolCount }));
  }
  const dur = msg.execSummary ? formatShortDuration(msg.execSummary.durationMs) : "";
  if (dur) traceSummaryParts.push(dur);
  const traceSummary = traceSummaryParts.join(" · ");
  const traceLabel = traceSummary ? `${traceAction} · ${traceSummary}` : traceAction;

  const animateArrival = useRef(isFreshArrival).current;
  const parsedQuote = parseQuotedMessage(msg.text);
  const msgBodyText = parsedQuote.body;
  const msgHasGenui = msg.role === "companion" && hasInlineGenui(msgBodyText);
  const inlineMedia = useMemo<MarkdownMedia | undefined>(() => {
    if (msg.role !== "companion" || !msg.artifacts.length) return;
    const files = new Map<string, CompanionArtifact>();
    const targets = new Map<string, string>();
    for (const art of msg.artifacts) {
      if (!inlineKind(art)) continue;
      files.set(art.artifactId, art);
      targets.set(art.artifactId.toLowerCase(), art.artifactId);
      const name = art.name.toLowerCase();
      if (!targets.has(name)) targets.set(name, art.artifactId);
    }
    if (!files.size) return;
    return {
      ids: [...files.keys()],
      resolve: (href) => targets.get(mediaTarget(href, companionId) ?? ""),
      render: (ids) => (
        <div className="companion-artifacts-grid" key={ids[0]}>
          {ids.map((id) => {
            const artifact = files.get(id);
            return (
              artifact && (
                <CompanionArtifactCard
                  key={id}
                  inline
                  companionId={companionId}
                  artifact={artifact}
                  onOpenImage={onOpenImage}
                  onPreviewArtifact={onPreviewArtifact}
                />
              )
            );
          })}
        </div>
      ),
    };
  }, [msg.role, msg.artifacts, companionId, onOpenImage, onPreviewArtifact]);
  const otherFiles = inlineMedia ? msg.artifacts.filter((art) => !inlineKind(art)) : msg.artifacts;
  const companionContent = msg.role === "companion" && (
    <>
      <Markdown
        text={msgBodyText}
        media={inlineMedia}
        companionId={companionId}
        workspaceId={companionFsWorkspaceId(companionId)}
        workspacePath={companionWorkspacePath}
        onLink={handleLink}
        onOpenFile={onOpenCompanionFile}
        onFillComposer={onUsePrompt}
      />
      <ComposioConnectCards text={msgBodyText} onContinue={onUsePrompt} />
    </>
  );
  const isQueuedUserMsg = msg.role === "user" && linkedTurn?.status === "queued";
  const isFailureNotice =
    msg.role === "system" &&
    (msg.intent === "alert" ||
      extractRawErrorFromNotice(msg.text).isMissingReply ||
      linkedTurn?.status === "failed" ||
      linkedTurn?.status === "unknown");

  return (
    <div
      data-index={index}
      data-row-key={rowKey}
      ref={measureEl}
      className={`companion-vrow${isHighlighted ? " is-highlighted" : ""}${isSearchHit ? " is-search-hit" : ""}${isSearchCurrent ? " is-search-current" : ""}`}
      data-group-prev={groupPrev ? "true" : undefined}
      data-group-next={groupNext ? "true" : undefined}
      data-fresh={animateArrival ? "true" : undefined}
      style={topCorrection ? { marginTop: topCorrection } : undefined}
    >
      {msg.role === "user" ? (
        <article
          className="companion-msg is-user"
          data-companion-msg-id={msg.messageId}
          data-companion-role="user"
          data-revealed={isRevealed ? "true" : undefined}
          onPointerDown={tap.onPointerDown}
          onPointerUp={onPointerUp}
          onContextMenu={(e) => onContextMenu(e, msg, linkedTurn)}
        >
          {msg.artifacts.length > 0 ? (
            <div className="companion-artifacts-grid is-user">
              {msg.artifacts.map((art, index) => (
                <CompanionArtifactCard
                  previewKey={msg.clientCommandId ? `${msg.clientCommandId}:${index}` : undefined}
                  key={art.artifactId}
                  companionId={companionId}
                  artifact={art}
                  onOpenImage={onOpenImage}
                  onPreviewArtifact={onPreviewArtifact}
                />
              ))}
            </div>
          ) : null}
          <div className="companion-msg-user-group">
            {parsedQuote.quote ? (
              <button
                type="button"
                className="companion-msg-quote-chip is-user"
                onClick={() => {
                  if (parsedQuote.quote) onJumpToMessage(parsedQuote.quote.messageId);
                }}
              >
                <span className="companion-msg-quote-bar" aria-hidden="true" />
                <span className="companion-msg-quote-copy">
                  <b className="ell">{parsedQuote.quote.author}</b>
                  <span className="ell">{parsedQuote.quote.excerpt}</span>
                </span>
              </button>
            ) : null}
            {msgBodyText.trim() || (!parsedQuote.quote && !msg.artifacts.length) ? (
              <div className="companion-msg-row is-user">
                <div className="companion-msg-side-tools is-user">
                  {isQueuedUserMsg && linkedTurn && onWithdrawQueued ? (
                    <button
                      type="button"
                      className="companion-msg-icon-btn"
                      aria-label={t("companion.stream.withdrawQueued")}
                      data-tip={t("companion.stream.withdrawQueued")}
                      onClick={() => void onWithdrawQueued(linkedTurn.turnId, msgBodyText || msg.text)}
                    >
                      <Icon name="undo" cls="xs" />
                    </button>
                  ) : null}
                  {onQuoteReply ? (
                    <button
                      type="button"
                      className="companion-msg-icon-btn"
                      aria-label={t("companion.stream.quoteReply")}
                      data-tip={t("companion.stream.quoteReply")}
                      onClick={() =>
                        onQuoteReply({
                          messageId: msg.messageId,
                          author: t("companion.stream.you"),
                          excerpt: buildQuoteExcerpt(msgBodyText || msg.artifacts[0]?.name || ""),
                        })
                      }
                    >
                      <Icon name="reply" cls="xs" />
                    </button>
                  ) : null}
                  {hasRichUserMarkdown(msgBodyText) ? (
                    <button
                      type="button"
                      className={`companion-msg-icon-btn${isRawUserMsg ? " is-ok" : ""}`}
                      aria-pressed={isRawUserMsg}
                      aria-label={t(isRawUserMsg ? "msg.viewRendered" : "msg.viewRaw")}
                      data-tip={t(isRawUserMsg ? "msg.viewRendered" : "msg.viewRaw")}
                      onClick={() => {
                        triggerHaptic(api.platform, api.ui, "selection");
                        onToggleRawUserMsg(msg.messageId);
                      }}
                    >
                      <Icon name={isRawUserMsg ? "read" : "code"} cls="xs" />
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className={`companion-msg-icon-btn${isCopied ? " is-ok" : ""}`}
                    aria-label={t("common.copy")}
                    data-tip={isCopied ? t("msg.copied") : t("common.copy")}
                    onClick={() => onCopyMessage(msg)}
                  >
                    <Icon name={isCopied ? "check" : "copy"} cls="xs" />
                  </button>
                  <span className="companion-msg-hover-time">{formatShortTime(msg.createdAt, locale)}</span>
                </div>
                <div
                  className="companion-msg-user-bubble"
                  data-rich={hasRichUserMarkdown(msgBodyText) && !isRawUserMsg ? "true" : undefined}
                  data-has-quote={parsedQuote.quote ? "true" : undefined}
                  data-group-prev={groupPrev ? "true" : undefined}
                  data-group-next={groupNext ? "true" : undefined}
                >
                  {msgBodyText.trim() ? (
                    <UserMessageContent
                      text={msgBodyText}
                      rawMode={isRawUserMsg}
                      workspaceId={companionFsWorkspaceId(companionId)}
                      workspacePath={companionWorkspacePath}
                      onOpenFile={onOpenCompanionFile}
                      onLink={handleLink}
                      onCopy={onClipboardCopy}
                    />
                  ) : null}
                </div>
              </div>
            ) : null}
          </div>
          <div className="companion-msg-touch-meta is-user" aria-hidden={!isRevealed || undefined}>
            <span className="companion-msg-touch-pill">
              <span className="companion-msg-touch-time">{formatShortTime(msg.createdAt, locale)}</span>
              {onQuoteReply ? (
                <button
                  type="button"
                  className="companion-msg-foot-btn"
                  aria-label={t("companion.stream.quoteReply")}
                  onClick={() =>
                    onQuoteReply({
                      messageId: msg.messageId,
                      author: t("companion.stream.you"),
                      excerpt: buildQuoteExcerpt(msgBodyText || msg.artifacts[0]?.name || ""),
                    })
                  }
                >
                  <Icon name="reply" cls="xs" />
                  <span>{t("companion.stream.quoteReply")}</span>
                </button>
              ) : null}
              <button
                type="button"
                className={`companion-msg-foot-btn${isCopied ? " is-ok" : ""}`}
                aria-label={t("common.copy")}
                onClick={() => onCopyMessage(msg)}
              >
                <Icon name={isCopied ? "check" : "copy"} cls="xs" />
                <span>{isCopied ? t("msg.copied") : t("common.copy")}</span>
              </button>
            </span>
          </div>
          {msg.refs.length > 0 ? (
            <div className="companion-refs-row is-user">
              {withOccurrenceKeys(visibleRefs, refIdentity).map(({ item: ref, key }) => (
                <button key={key} type="button" className="companion-ref-pill" onClick={() => onOpenMessageRef(ref)}>
                  <Icon name={refIcon(ref.kind)} cls="xs" />
                  <span className="ell">{refLabel(ref)}</span>
                </button>
              ))}
              {hiddenRefCount > 0 ? (
                <button
                  type="button"
                  className="companion-ref-pill is-more"
                  onClick={() => onExpandRefs(msg.messageId)}
                >
                  {t("companion.stream.moreRefs", { n: hiddenRefCount })}
                </button>
              ) : null}
            </div>
          ) : null}
          {isQueuedUserMsg && isRevealed && linkedTurn ? (
            <div className="companion-msg-delivered is-queued">
              <Icon name="clock" cls="xs" />
              <span>{t("companion.turn.status.queued")}</span>
              {onWithdrawQueued ? (
                <button
                  type="button"
                  className="companion-msg-inline-link"
                  onClick={() => void onWithdrawQueued(linkedTurn.turnId, msgBodyText || msg.text)}
                >
                  {t("companion.stream.withdrawQueued")}
                </button>
              ) : null}
            </div>
          ) : null}
        </article>
      ) : msg.role === "system" ? (
        <article className="companion-msg is-system">
          {isFailureNotice ? (
            <CompanionFailureSystemCard
              msg={msg}
              turn={linkedTurn}
              originMsg={originMsg}
              locale={locale}
              onRetry={onRetryTurn}
              onCheck={onCheckTurn}
              onEditPrompt={onUsePrompt}
              onOpenProviders={onOpenProviders}
              onOpenSettings={onOpenSettings}
              onInspectTurn={onPeekRun}
            />
          ) : (
            <div className="companion-msg-system-line">
              <Icon name="info" cls="xs" />
              <span>{msg.text}</span>
              <span className="companion-msg-time">{formatShortTime(msg.createdAt, locale)}</span>
              {msg.turnId ? (
                <button type="button" className="companion-msg-system-link" onClick={() => onPeekRun(msg.turnId)}>
                  <span>{traceAction}</span>
                  <Icon name="chev" cls="xs" />
                </button>
              ) : null}
            </div>
          )}
        </article>
      ) : (
        <article
          className="companion-msg is-companion"
          data-companion-msg-id={msg.messageId}
          data-companion-role="companion"
          data-revealed={isRevealed ? "true" : undefined}
          onPointerDown={tap.onPointerDown}
          onPointerUp={onPointerUp}
          onContextMenu={(e) => onContextMenu(e, msg, linkedTurn)}
        >
          <div className="companion-msg-companion-col">
            <div className="companion-msg-companion-lead">
              {resolvedSourceLabel ||
              msg.sourceLabel ||
              (intent !== "answer" && intent !== "question" && intent !== "progress") ? (
                <div className="companion-msg-overline">
                  {intent !== "answer" && intent !== "question" && intent !== "progress" ? (
                    <span>{t(`companion.intent.${intent}`)}</span>
                  ) : null}
                  {resolvedSourceLabel || msg.sourceLabel ? (
                    <span>{resolvedSourceLabel || msg.sourceLabel}</span>
                  ) : null}
                </div>
              ) : null}
              {parsedQuote.quote ? (
                <button
                  type="button"
                  className="companion-msg-quote-chip is-companion"
                  onClick={() => {
                    if (parsedQuote.quote) onJumpToMessage(parsedQuote.quote.messageId);
                  }}
                >
                  <span className="companion-msg-quote-bar" aria-hidden="true" />
                  <span className="companion-msg-quote-copy">
                    <b className="ell">{parsedQuote.quote.author}</b>
                    <span className="ell">{parsedQuote.quote.excerpt}</span>
                  </span>
                </button>
              ) : null}
              <div className="companion-msg-row is-companion" data-has-genui={msgHasGenui ? "true" : undefined}>
                <div
                  className="companion-msg-bubble"
                  data-intent={intent}
                  data-urgency={msg.urgency}
                  data-pending-choice={hasPendingChoice ? "true" : undefined}
                  data-has-quote={parsedQuote.quote ? "true" : undefined}
                  data-has-genui={msgHasGenui ? "true" : undefined}
                  data-group-prev={groupPrev ? "true" : undefined}
                  data-group-next={groupNext ? "true" : undefined}
                >
                  {isCompanionProgressUpdate(msg) &&
                  !msgHasGenui &&
                  !inlineMedia &&
                  !msg.refs.length &&
                  !parsedQuote.quote ? (
                    <ProgressBody key={msgBodyText} reveal={isSearchCurrent || isHighlighted} onRead={onReadProgress}>
                      {companionContent}
                    </ProgressBody>
                  ) : (
                    <div className="companion-msg-body prose-a">{companionContent}</div>
                  )}
                </div>
                <div className="companion-msg-side-meta is-companion">
                  <div className="companion-msg-side-row">
                    <span className="companion-msg-hover-time">{formatShortTime(msg.createdAt, locale)}</span>
                    {onQuoteReply ? (
                      <button
                        type="button"
                        className="companion-msg-icon-btn"
                        aria-label={t("companion.stream.quoteReply")}
                        data-tip={t("companion.stream.quoteReply")}
                        onClick={() =>
                          onQuoteReply({
                            messageId: msg.messageId,
                            author: companionName,
                            excerpt: buildQuoteExcerpt(msgBodyText || msg.artifacts[0]?.name || ""),
                          })
                        }
                      >
                        <Icon name="reply" cls="xs" />
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className={`companion-msg-icon-btn${isCopied ? " is-ok" : ""}`}
                      aria-label={t("common.copy")}
                      data-tip={isCopied ? t("msg.copied") : t("common.copy")}
                      onClick={() => onCopyMessage(msg)}
                    >
                      <Icon name={isCopied ? "check" : "copy"} cls="xs" />
                    </button>
                    {ttsEnabled ? (
                      <button
                        type="button"
                        className="companion-msg-icon-btn"
                        aria-label={isSpeaking ? t("companion.voice.stop") : t("companion.voice.play")}
                        data-tip={isSpeaking ? t("companion.voice.stop") : t("companion.voice.play")}
                        onClick={() => {
                          if (isSpeaking) onStopSpeaking();
                          else void onSpeak(msg.messageId, stripMarkdownForSpeech(msg.text));
                        }}
                      >
                        <Icon name={isSpeaking ? "mute" : "volume"} cls="xs" />
                      </button>
                    ) : null}
                  </div>
                  {msg.turnId ? (
                    <button
                      type="button"
                      className="companion-msg-trace-btn"
                      aria-label={traceLabel}
                      data-tip={traceAction}
                      onClick={() => onPeekRun(msg.turnId)}
                    >
                      <span className="ell">{traceSummary || traceAction}</span>
                      <Icon name="chev" cls="xs" />
                    </button>
                  ) : null}
                </div>
              </div>
            </div>

            {linkedDelegations.length > 0 ? (
              <div className="companion-stream-delegations">
                {linkedDelegations.map((del) => (
                  <CompanionDelegationCard
                    key={del.delegationId}
                    delegation={del}
                    currentCompanionId={companionId}
                    currentHostId={companionHostId}
                    targets={delegationTargets}
                    variant="stream"
                    onReply={onReplyDelegation}
                    onOpenArtifact={(path) => onOpenCompanionFile(path)}
                  />
                ))}
              </div>
            ) : null}

            {otherFiles.length > 0 ? (
              <div className="companion-artifacts-grid">
                {otherFiles.map((art) => (
                  <CompanionArtifactCard
                    key={art.artifactId}
                    companionId={companionId}
                    artifact={art}
                    onOpenImage={onOpenImage}
                    onPreviewArtifact={onPreviewArtifact}
                  />
                ))}
              </div>
            ) : null}

            {msg.choices.length > 0 ? (
              <div className="companion-choice-row">
                {msg.choices.map((choice) => {
                  const busy = answeringChoiceId === choice.id;
                  return (
                    <button
                      key={choice.id}
                      type="button"
                      className="companion-choice-pill"
                      aria-pressed={choice.chosen}
                      disabled={anyChoicePicked || !!answeringChoiceId}
                      onClick={() => {
                        triggerHaptic(api.platform, api.ui, "selection");
                        void onPickChoice(msg, choice.id);
                      }}
                    >
                      <span className="companion-choice-mark" aria-hidden="true">
                        {choice.chosen ? <Icon name="check" cls="xs" /> : busy ? <span className="spin" /> : null}
                      </span>
                      <span>{choice.label}</span>
                    </button>
                  );
                })}
              </div>
            ) : null}

            {msg.refs.length > 0 ? (
              <div className="companion-refs-row">
                {withOccurrenceKeys(visibleRefs, refIdentity).map(({ item: ref, key }) => (
                  <button key={key} type="button" className="companion-ref-pill" onClick={() => onOpenMessageRef(ref)}>
                    <Icon name={refIcon(ref.kind)} cls="xs" />
                    <span className="ell">{refLabel(ref)}</span>
                  </button>
                ))}
                {hiddenRefCount > 0 ? (
                  <button
                    type="button"
                    className="companion-ref-pill is-more"
                    onClick={() => onExpandRefs(msg.messageId)}
                  >
                    {t("companion.stream.moreRefs", { n: hiddenRefCount })}
                  </button>
                ) : null}
              </div>
            ) : null}

            <div className="companion-msg-touch-meta is-companion" aria-hidden={!isRevealed || undefined}>
              <span className="companion-msg-touch-pill">
                <span className="companion-msg-touch-time">{formatShortTime(msg.createdAt, locale)}</span>
                {msg.turnId ? (
                  <button
                    type="button"
                    className="companion-msg-foot-btn is-trace"
                    aria-label={traceLabel}
                    onClick={() => onPeekRun(msg.turnId)}
                  >
                    <span>{traceSummary || traceAction}</span>
                    <Icon name="chev" cls="xs" />
                  </button>
                ) : null}
                {onQuoteReply ? (
                  <button
                    type="button"
                    className="companion-msg-foot-btn"
                    aria-label={t("companion.stream.quoteReply")}
                    onClick={() =>
                      onQuoteReply({
                        messageId: msg.messageId,
                        author: companionName,
                        excerpt: buildQuoteExcerpt(msgBodyText || msg.artifacts[0]?.name || ""),
                      })
                    }
                  >
                    <Icon name="reply" cls="xs" />
                    <span>{t("companion.stream.quoteReply")}</span>
                  </button>
                ) : null}
                <button
                  type="button"
                  className={`companion-msg-foot-btn${isCopied ? " is-ok" : ""}`}
                  aria-label={t("common.copy")}
                  onClick={() => onCopyMessage(msg)}
                >
                  <Icon name={isCopied ? "check" : "copy"} cls="xs" />
                  <span>{isCopied ? t("msg.copied") : t("common.copy")}</span>
                </button>
                {ttsEnabled ? (
                  <button
                    type="button"
                    className="companion-msg-foot-btn"
                    onClick={() => {
                      if (isSpeaking) onStopSpeaking();
                      else void onSpeak(msg.messageId, stripMarkdownForSpeech(msg.text));
                    }}
                  >
                    <Icon name={isSpeaking ? "mute" : "volume"} cls="xs" />
                    <span>{isSpeaking ? t("companion.voice.stop") : t("companion.voice.play")}</span>
                  </button>
                ) : null}
              </span>
            </div>
          </div>
        </article>
      )}
      {workerCards}
    </div>
  );
});
