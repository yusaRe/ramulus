import { useMemo } from "react";
import { useHostTree } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { useShell } from "../shell/context.ts";
import type { DestDef } from "../shell/types.ts";
import { useUi } from "../state/ui-store.ts";
import { deferredSurface, lazyModule, SurfacePending } from "../ui/lazy-chunk.tsx";
import { useOverlays } from "../ui/overlays.tsx";

const EffectivePreviewModal = deferredSurface(() =>
  import("./library/EffectivePreview.tsx").then((m) => ({ default: m.EffectivePreviewModal })),
);

function useLibraryCommands() {
  const api = useShell();
  const t = useT();
  const overlays = useOverlays();
  const workspaces = useHostTree((state) => state.workspaces);
  const agent = useUi((s) => s.filter["library:agentFilter"] || undefined);
  const activeWs = useUi((state) => state.ws);
  const rawScope = useUi((state) => state.filter["library:scope"]);
  const legacyWs = useUi((state) => state.filter["library:workspace"]);
  const workspace = useMemo(() => {
    const available = workspaces.filter((w) => !w.archived);
    const scopeValue = rawScope ?? (legacyWs ? legacyWs : "global");
    const targetId = scopeValue === "global" ? activeWs : scopeValue;
    return available.find((w) => w.id === targetId) ?? (scopeValue === "global" ? available[0] : null) ?? null;
  }, [activeWs, legacyWs, rawScope, workspaces]);
  return useMemo(
    () =>
      workspace
        ? [
            {
              group: "palette.groupCommands" as const,
              label: t("palette.openEffectiveLibrary"),
              icon: "read" as const,
              run: () => {
                api.go("library");
                overlays.dialog(() => <EffectivePreviewModal workspaceId={workspace.id} focusedExecutor={agent} />, {
                  title: t("library.instr.previewEffective"),
                  cls: "wide library-editor-dialog lib-preview-dialog",
                });
              },
            },
          ]
        : [],
    [api, overlays, workspace, t, agent],
  );
}

const libraryViews = lazyModule(() => import("./LibraryViews.tsx"));
const LibraryBody = libraryViews.pick("LibraryBody", null);
const LibraryPage = libraryViews.pick("LibraryPage", <SurfacePending variant="list" labelKey="library.loading" />);
const LibraryCrumb = libraryViews.pick("LibraryCrumb", null);

export const libraryDestination: DestDef = {
  id: "library",
  label: "rail.library",
  railLabel: "rail.library.short",
  icon: "context",
  tip: "rail.libraryTip",
  SidebarBody: LibraryBody,
  Single: LibraryPage,
  Crumb: LibraryCrumb,
  preload: () => {
    void libraryViews.preload();
  },
  useCommands: useLibraryCommands,
};
