import { HostRequestError } from "@ramulus/client";
import { hostFsLocation } from "@ramulus/core";
import type { TokenizerExtension } from "marked";
import { useHostStore } from "../../host.tsx";
import { useT } from "../../i18n.tsx";
import { useHostResource } from "../../model/use-host-resource.ts";
import { deferredSurface } from "../../ui/lazy-chunk.tsx";
import { SurfacePending } from "../../ui/SurfacePending.tsx";
import { resolveFileTarget, type WorkspacePathCandidate } from "./workspace-href.ts";

function VisualizationPending() {
  return (
    <div className="rich-loading" style={{ minHeight: 320 }}>
      <SurfacePending variant="inline" labelKey="file.loading" />
    </div>
  );
}

const LazyInlineHtmlCard = deferredSurface(
  () => import("./InlineHtmlCard.tsx").then((m) => ({ default: m.InlineHtmlCard })),
  <VisualizationPending />,
);

// Codex emits a private-use delimited JSON object on its own line in the reply.
const prefix = "\uE200visualize\uE202";
const end = "\uE201";
export const visualizationTokenizer: TokenizerExtension = {
  name: "visualizationReference",
  level: "block",
  start(src) {
    const i = src.indexOf(`\n${prefix}`);
    return i < 0 ? undefined : i + 1;
  },
  tokenizer(src, tokens) {
    if (tokens !== this.lexer.tokens || !src.startsWith(prefix)) return;
    const newline = src.indexOf("\n");
    const raw = newline < 0 ? src : src.slice(0, newline);
    return { type: "visualizationReference", raw };
  },
};

function parseReference(raw: string) {
  const line = raw.trimEnd();
  if (!line.endsWith(end) || line.length > 8192) return null;
  try {
    const ref: { path?: unknown; title?: unknown; mode?: unknown } | null = JSON.parse(
      line.slice(prefix.length, -end.length),
    );
    if (typeof ref?.path !== "string") return null;
    const path = ref.path.replaceAll("\\", "/");
    if (!/^(?:\/(?!\/)|[a-z]:\/)/i.test(path) || /\p{Cc}/u.test(path) || !/\.html?$/i.test(path)) return null;
    // Keep literal %, # and ? when using the Markdown file resolver.
    const href = `file://${path.split("/").map(encodeURIComponent).join("/")}`;
    return { href, title: typeof ref.title === "string" ? ref.title.trim() : "", wide: ref.mode === "wide" };
  } catch {
    return null;
  }
}

const htmlSize = (text: string) => text.length * 2;

export function VisualizationReference({
  raw,
  streaming,
  workspaceId,
  workspacePath,
  workspaces,
}: {
  raw: string;
  streaming: boolean;
  workspaceId?: string | undefined;
  workspacePath?: string | null | undefined;
  workspaces?: readonly WorkspacePathCandidate[] | null | undefined;
}) {
  const t = useT();
  const host = useHostStore();
  const ref = parseReference(raw);
  const file =
    ref && workspaceId
      ? resolveFileTarget({
          href: ref.href,
          activeWorkspaceId: workspaceId,
          activeWorkspacePath: workspacePath,
          workspaces,
        })
      : null;
  const target =
    file?.kind === "external-local"
      ? hostFsLocation(file.absPath, workspaceId)
      : file?.kind === "workspace"
        ? file
        : null;
  const resource = useHostResource(
    host,
    target && !streaming ? `visualization:${target.workspaceId}:${target.path}` : null,
    async (signal) => {
      if (!target) throw new Error(t("rich.visualization.unavailable"));
      const file = await host.client.readFile(target.workspaceId, target.path, signal).catch((error: unknown) => {
        if (error instanceof HostRequestError) {
          if (error.status === 404)
            throw new Error(t("file.notFound", { name: target.path.split("/").at(-1) ?? target.path }));
          if (error.status === 403) throw new Error(t("err.forbidden"));
        }
        throw error;
      });
      if (!file.text?.trim() || file.truncated || file.size > 1024 * 1024)
        throw new Error(t("rich.visualization.unreadable"));
      return file.text;
    },
    { sizeOf: htmlSize, staleTimeMs: 30_000, gcTimeMs: 300_000, tags: target ? [`files:${target.workspaceId}`] : [] },
  );
  if (streaming || resource.loading) return <VisualizationPending />;
  if (!ref || !target || resource.error || !resource.data) {
    return (
      <div className="rich-card rich-err-banner" role="status">
        <span>{resource.error || t("rich.visualization.unavailable")}</span>
        {target && (
          <button type="button" className="btn xs" onClick={() => void resource.refresh()}>
            {t("common.retry")}
          </button>
        )}
      </div>
    );
  }
  return (
    <LazyInlineHtmlCard
      key={`${target.workspaceId}:${target.path}`}
      code={resource.data}
      lang="html preview"
      visualization={{ title: ref.title || t("rich.visualization.title"), wide: ref.wide }}
    />
  );
}
