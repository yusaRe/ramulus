import { createRequire } from "node:module";
import { isFileServingAllowed, normalizePath, resolveConfig } from "vite";
import { expect, it } from "vitest";
import { ramulusAssetPerfPlugin } from "./vite-perf-plugin.ts";

const workbenchRequire = createRequire(import.meta.url);

it("serves linked KaTeX and typography fonts without opening the whole package or replacing existing roots", async () => {
  // Keep dependencies outside the allowed source directory even with a local node_modules.
  const config = await resolveConfig(
    {
      configFile: false,
      envFile: false,
      plugins: [ramulusAssetPerfPlugin()],
      server: { fs: { allow: [import.meta.dirname] } },
    },
    "serve",
  );
  const allowed = (path: string) => isFileServingAllowed(config, `/@fs/${normalizePath(path)}`);
  expect(config.server.fs.strict).toBe(true);
  expect(allowed(import.meta.filename)).toBe(true);
  expect(allowed(workbenchRequire.resolve("katex/dist/fonts/KaTeX_Math-Italic.woff2"))).toBe(true);
  expect(allowed(workbenchRequire.resolve("katex/dist/fonts/KaTeX_Size3-Regular.woff2"))).toBe(true);
  expect(allowed(workbenchRequire.resolve("katex/dist/katex.min.css"))).toBe(false);
  for (const family of ["inter", "newsreader", "jetbrains-mono", "fira-code"]) {
    const id = `@fontsource-variable/${family}`;
    expect(allowed(workbenchRequire.resolve(`${id}/files/${family}-latin-wght-normal.woff2`))).toBe(true);
    expect(allowed(workbenchRequire.resolve(id))).toBe(false);
  }
});
