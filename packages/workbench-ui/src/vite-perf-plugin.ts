// Shared Vite build optimizations for Web, Desktop renderer, and Mobile shells:
// 1. Deduplicate katex imports (e.g. mermaid's older katex) to workbench-ui's single katex copy.
// 2. Strip legacy .ttf/.woff @font-face fallbacks from KaTeX CSS before asset extraction (woff2 only).
// 3. Minify raw Three.js ESM sources (?raw) at build time (-1.5 MB raw payload).
// 4. Stable vendor manualChunks for long-term HTTP/SW caching and parallel V8 parsing.
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { normalizePath, type Plugin, transformWithEsbuild } from "vite";

const KATEX_LEGACY_FONT_FALLBACK_RE =
  /,\s*url\([^()\r\n]+\.(?:woff|ttf)(?:\?[^()\r\n]*)?\)\s*format\(["'](?:woff|truetype)["']\)/g;

const THREE_RAW_RE = /\/three\/build\/three\.(?:core|module)\.js\?raw$/;

const workbenchRequire = createRequire(import.meta.url);
let canonicalKatexEntry: string | null = null;
function resolveCanonicalKatex(specifier: string): string | null {
  try {
    if (specifier === "katex") {
      canonicalKatexEntry ??= workbenchRequire.resolve("katex");
      return canonicalKatexEntry;
    }
    if (specifier.startsWith("katex/")) {
      return workbenchRequire.resolve(specifier);
    }
  } catch {
    return null;
  }
  return null;
}

export function ramulusAssetPerfPlugin(): Plugin[] {
  return [
    {
      name: "ramulus-katex-dev-fonts",
      apply: "serve",
      configResolved({ server }) {
        // pnpm can link font packages from outside the workspace. CSS imports are
        // served as modules, but relative font URLs are separate static reads.
        const css = workbenchRequire.resolve("katex/dist/katex.min.css");
        server.fs.allow.push(normalizePath(join(dirname(css), "fonts")));
        for (const family of ["inter", "newsreader", "jetbrains-mono", "fira-code"]) {
          const entry = workbenchRequire.resolve(`@fontsource-variable/${family}`);
          server.fs.allow.push(normalizePath(join(dirname(entry), "files")));
        }
      },
    },
    buildAssetPerfPlugin(),
  ];
}

function buildAssetPerfPlugin(): Plugin {
  return {
    name: "ramulus-asset-perf",
    apply: "build",
    enforce: "pre",
    resolveId(source) {
      if (source === "katex" || source.startsWith("katex/")) {
        return resolveCanonicalKatex(source);
      }
      return null;
    },
    async transform(code, id) {
      if (id.includes("/katex/") && id.endsWith(".css")) {
        const stripped = code.replace(KATEX_LEGACY_FONT_FALLBACK_RE, "");
        if (stripped !== code) return { code: stripped, map: null };
      }
      if (THREE_RAW_RE.test(id)) {
        // Unwrap Vite's `export default "..."` or raw source before minifying.
        const trimmed = code.trim();
        if (trimmed.startsWith("export default ")) {
          const literal = trimmed.slice("export default ".length).replace(/;$/, "").trim();
          try {
            const rawJs = JSON.parse(literal) as string;
            const minified = await transformWithEsbuild(rawJs, id.replace(/\?raw$/, ""), {
              loader: "js",
              minify: true,
              target: "es2022",
            });
            return { code: `export default ${JSON.stringify(minified.code)};`, map: null };
          } catch {
            // Fall back to original raw source on unexpected format.
          }
        }
      }
      return null;
    },
  };
}

export function ramulusManualChunks(id: string): string | undefined {
  const norm = id.replace(/\\/g, "/");
  const i18nMatch = norm.match(/\/packages\/i18n\/src\/catalogs\/([^/]+)\.ts$/);
  if (i18nMatch?.[1]) return `i18n-${i18nMatch[1]}`;
  if (!norm.includes("/node_modules/")) return undefined;
  if (
    norm.includes("/node_modules/react/") ||
    norm.includes("/node_modules/react-dom/") ||
    norm.includes("/node_modules/scheduler/")
  ) {
    return "vendor-react";
  }
  if (norm.includes("/node_modules/zod/")) return "vendor-zod";
  if (
    norm.includes("/node_modules/i18next") ||
    norm.includes("/node_modules/intl-messageformat") ||
    norm.includes("/node_modules/@formatjs/")
  ) {
    return "vendor-i18n";
  }
  if (norm.includes("/node_modules/marked/") || norm.includes("/node_modules/dompurify/")) {
    return "vendor-markdown";
  }
  if (norm.includes("/node_modules/@tanstack/")) return "vendor-virtual";
  // Keep lazy-only libraries (@tiptap, prosemirror-*, @codemirror, @xterm, pdfjs-dist, katex, mermaid) out of manualChunks so
  // Rollup never hoists __vitePreload or commonjs helpers into them and turns them into eager boot preloads.
  return undefined;
}
