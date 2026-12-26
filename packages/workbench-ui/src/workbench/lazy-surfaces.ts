// Shared lazy Workbench tab & inspector surfaces.
// Sharing one `deferredSurface` / `recoverableLazy` wrapper across Workbench, Companion, Right Sidebar,
// and the preload engine ensures preloaded chunks render synchronously on frame 0 everywhere.
import { createElement } from "react";
import { deferredSurface, recoverableLazy, SurfacePending } from "../ui/lazy-chunk.tsx";
import { ThreadPanePending } from "./ThreadLoading.tsx";

export const FileView = deferredSurface(
  () => import("./FileView.tsx").then((m) => ({ default: m.FileView })),
  createElement(SurfacePending, { labelKey: "file.loading" }),
);
export const DiffView = deferredSurface(
  () => import("./DiffView.tsx").then((m) => ({ default: m.DiffView })),
  createElement(SurfacePending, { labelKey: "changes.loadingDiff" }),
);
export const WorktreeDiffView = deferredSurface(
  () => import("./WorktreeDiffView.tsx").then((m) => ({ default: m.WorktreeDiffView })),
  createElement(SurfacePending, { labelKey: "changes.loadingDiff" }),
);
export const TerminalView = recoverableLazy(() => import("./TerminalView.tsx"));
export const BrowserView = deferredSurface(() => import("./BrowserView.tsx").then((m) => ({ default: m.BrowserView })));
export const ComputerTabView = deferredSurface(() =>
  import("../computer/ComputerTabView.tsx").then((m) => ({ default: m.ComputerTabView })),
);
export const ContextInspector = deferredSurface(() =>
  import("./ContextInspector.tsx").then((m) => ({ default: m.ContextInspector })),
);
export const GoalEditorView = deferredSurface(() =>
  import("./GoalEditorView.tsx").then((m) => ({ default: m.GoalEditorView })),
);
export const GraphView = deferredSurface(() => import("./GraphView.tsx").then((m) => ({ default: m.GraphView })));
export const ProjectDetail = deferredSurface(() =>
  import("./ProjectDetail.tsx").then((m) => ({ default: m.ProjectDetail })),
);
export const ChangesPanel = deferredSurface(
  () => import("./ChangesPanel.tsx").then((m) => ({ default: m.ChangesPanel })),
  createElement(SurfacePending, { variant: "sidebar" }),
);
export const Conversation = deferredSurface(
  () => import("./Conversation.tsx").then((m) => ({ default: m.Conversation })),
  createElement(ThreadPanePending),
);
export const preloadConversation = () => Conversation.preload();
export const NewAgentDraft = deferredSurface(() =>
  import("./NewAgent.tsx").then((m) => ({ default: m.NewAgentDraft })),
);
export const WorkbenchRight = deferredSurface(
  () => import("./Right.tsx").then((m) => ({ default: m.WorkbenchRight })),
  createElement(SurfacePending, { variant: "sidebar" }),
);
