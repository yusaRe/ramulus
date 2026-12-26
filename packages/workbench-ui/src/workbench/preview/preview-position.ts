import { createContext, type RefObject, useContext, useEffectEvent, useLayoutEffect, useMemo } from "react";
import { getFileViewState, setFileViewState } from "../model/file-sessions.ts";

// Only workspace text tabs share this bounded cache with the source editor.
// Standalone documents, attachments and spreadsheet sheets stay independent.
export const PreviewFileContext = createContext<{ ws: string; path: string; version: string } | null>(null);

export interface PreviewSection {
  index: number;
  offset: number;
  scrollTop: number;
}

export function usePreviewPosition(
  ref: RefObject<HTMLElement | null>,
  {
    ready = true,
    remember = true,
    section,
  }: { ready?: boolean; remember?: boolean; section?: RefObject<PreviewSection | null> } = {},
) {
  const file = useContext(PreviewFileContext);
  const saved = useMemo(() => {
    if (!file) return;
    const preview = getFileViewState(file.ws, file.path)?.preview;
    return preview?.version === file.version ? preview : undefined;
  }, [file]);
  const canRemember = useEffectEvent(() => remember);

  useLayoutEffect(() => {
    const node = ref.current;
    if (!node || !file || !ready) return;
    if (saved) {
      node.scrollTop = saved.top;
      node.scrollLeft = saved.left;
    }
    // Keep scroll events local. An evicted tab can already be collapsed
    // when it unmounts, so never read the hidden layout during cleanup.
    let top: number | undefined;
    let left = 0;
    const track = () => {
      if (!canRemember()) return;
      top = Math.max(0, node.scrollTop);
      left = Math.max(0, node.scrollLeft);
    };
    node.addEventListener("scroll", track, { passive: true });
    return () => {
      node.removeEventListener("scroll", track);
      if (top === undefined) return;
      const { ws, path, version } = file;
      const anchor = section?.current;
      setFileViewState(ws, path, {
        scrollTop: 0,
        ...getFileViewState(ws, path),
        preview: {
          version,
          top,
          left,
          ...(anchor && anchor.scrollTop === top ? { section: { index: anchor.index, offset: anchor.offset } } : {}),
        },
      });
    };
  }, [file, ready, ref, saved, section]);

  // Seed virtual rows before the first commit instead of painting row zero.
  return saved;
}
