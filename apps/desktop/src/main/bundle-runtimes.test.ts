import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  rebrandMacAppBundle,
  type StagedRuntimesManifest,
  stageBuiltinsCatalog,
  stageManagedRuntimes,
} from "../../scripts/bundle-computer.ts";
import {
  beforeBuild,
  detectRuntimeShim,
  inspectNativeExecutable,
  RAMULUS_RUNTIME_SHIM_MARKER,
  validateNativeBinaryForTarget,
  verifyPackagedResources,
} from "../../scripts/verify-packaged-host.mjs";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeFakeMachOBuf(arch: "arm64" | "x64"): Buffer {
  const buf = Buffer.alloc(32);
  buf.writeUInt32BE(0xcffaedfe, 0); // MH_CIGAM_64 (64-bit LE Mach-O)
  buf.writeUInt32LE(arch === "arm64" ? 0x0100000c : 0x01000007, 4);
  return buf;
}

function makeFakeElfBuf(arch: "arm64" | "x64"): Buffer {
  const buf = Buffer.alloc(32);
  buf[0] = 0x7f;
  buf[1] = 0x45;
  buf[2] = 0x4c;
  buf[3] = 0x46;
  buf[4] = 2; // 64-bit
  buf[5] = 1; // little-endian
  buf.writeUInt16LE(arch === "arm64" ? 0x00b7 : 0x003e, 18);
  return buf;
}

function makeFakePeBuf(arch: "arm64" | "x64"): Buffer {
  const buf = Buffer.alloc(128);
  buf[0] = 0x4d; // M
  buf[1] = 0x5a; // Z
  buf.writeUInt32LE(0x40, 60); // e_lfanew = 64
  buf[0x40] = 0x50; // P
  buf[0x41] = 0x45; // E
  buf[0x42] = 0x00;
  buf[0x43] = 0x00;
  buf.writeUInt16LE(arch === "arm64" ? 0xaa64 : 0x8664, 0x44);
  return buf;
}

describe("stageManagedRuntimes", () => {
  it("stages POSIX binaries, writes SHA-256 manifest, and generates uvx and excludes Bun aliases", () => {
    if (process.platform === "win32") return;
    const srcDir = makeTempDir("ramulus-rt-src-");
    const resDir = makeTempDir("ramulus-rt-res-");

    const fakeBunScript = "#!/bin/sh\necho 1.4.2\n";
    const fakeBins: Record<string, string> = {
      bun: fakeBunScript,
      uv: "#!/bin/sh\necho uv 0.8.3\n",
      rg: "#!/bin/sh\necho ripgrep 14.1.1\n",
    };
    for (const [name, script] of Object.entries(fakeBins)) {
      const p = join(srcDir, name);
      writeFileSync(p, script);
      chmodSync(p, 0o755);
    }

    const result = stageManagedRuntimes(resDir, {
      platform: process.platform,
      arch: process.arch,
      stageRuntimesDir: srcDir,
      requireBundled: true,
      allowScriptBinaries: true,
    });

    expect(result.staged).toEqual(["uv", "rg"]);
    expect(result.missing).toEqual([]);
    expect(existsSync(join(result.binDir, "bunx"))).toBe(false);
    expect(existsSync(join(result.binDir, "npx"))).toBe(false);
    expect(existsSync(join(result.binDir, "uvx"))).toBe(true);

    const manifest = JSON.parse(readFileSync(result.manifestPath, "utf8")) as StagedRuntimesManifest;
    expect(manifest.schemaVersion).toBe(1);
    expect(manifest.runtimes.bun).toBeUndefined();
    expect(manifest.runtimes.uv?.version).toBe("uv 0.8.3");
    expect(manifest.runtimes.rg?.version).toBe("ripgrep 14.1.1");
    expect(manifest.runtimes.uv?.sha256).toBe(
      createHash("sha256")
        .update(readFileSync(join(srcDir, "uv")))
        .digest("hex"),
    );
    expect(manifest.runtimes.uv?.shims).toEqual(["bin/uvx"]);
    expect(statSync(join(result.binDir, "uv")).mode & 0o111).toBeGreaterThan(0);
    expect(statSync(join(result.binDir, "uvx")).mode & 0o111).toBeGreaterThan(0);
  });

  it("stages only approved Windows tools and excludes Git and Bun", () => {
    const srcDir = makeTempDir("ramulus-rt-win-src-");
    const resDir = makeTempDir("ramulus-rt-win-res-");
    for (const exe of ["bun.exe", "uv.exe", "rg.exe", "git.exe"]) {
      writeFileSync(join(srcDir, exe), makeFakePeBuf("x64"));
    }

    const result = stageManagedRuntimes(resDir, {
      platform: "win32",
      arch: "x64",
      stageRuntimesDir: srcDir,
      requireBundled: true,
      probeVersion: false,
    });

    expect(result.staged).toEqual(["uv", "rg"]);
    expect(result.missing).toEqual([]);
    expect(existsSync(join(result.binDir, "git.exe"))).toBe(false);
    expect(existsSync(join(result.binDir, "bun.exe"))).toBe(false);
    expect(existsSync(join(result.binDir, "npx.cmd"))).toBe(false);
    expect(readFileSync(join(result.binDir, "uvx.cmd"), "utf8")).toContain('"%~dp0uv.exe" tool run %*');
  });

  it("skips Ramulus shims, shell wrappers, and wrong-arch binaries on PATH when discovering runtimes", () => {
    if (process.platform === "win32") return;
    const root = makeTempDir("ramulus-rt-path-");
    const ramulusShimDir = join(root, ".ramulus", "runtimes", "bin");
    const miseShimDir = join(root, "mise-shims");
    const wrongArchDir = join(root, "x64-bin");
    const realBinDir = join(root, "real-bin");
    const resDir = join(root, "resources");

    for (const d of [ramulusShimDir, miseShimDir, wrongArchDir, realBinDir]) {
      mkdirSync(d, { recursive: true });
    }

    // 1. Self-forwarding Ramulus shims earlier on PATH (exact failure mode from packaging inside Ramulus)
    for (const name of ["uv", "uvx", "rg"]) {
      const p = join(ramulusShimDir, name);
      writeFileSync(p, `#!/bin/sh\nexec '/Applications/Ramulus.app/Contents/Resources/runtimes/bin/${name}' "$@"\n`, {
        mode: 0o755,
      });
      chmodSync(p, 0o755);
    }

    // 2. Generic shell wrapper shims (e.g. mise/asdf)
    for (const name of ["uv", "rg"]) {
      const p = join(miseShimDir, name);
      writeFileSync(p, `#!/bin/sh\nexec mise exec -- ${name} "$@"\n`, { mode: 0o755 });
      chmodSync(p, 0o755);
    }

    // 3. Wrong-arch Mach-O binaries (x64 when packaging arm64)
    for (const name of ["uv", "rg"]) {
      const p = join(wrongArchDir, name);
      writeFileSync(p, makeFakeMachOBuf("x64"), { mode: 0o755 });
      chmodSync(p, 0o755);
    }

    // 4. Genuine arm64 Mach-O binaries later on PATH + a bogus shell shim sibling uvx
    const realArm64 = makeFakeMachOBuf("arm64");
    for (const name of ["uv", "rg"]) {
      const p = join(realBinDir, name);
      writeFileSync(p, realArm64, { mode: 0o755 });
      chmodSync(p, 0o755);
    }
    writeFileSync(
      join(realBinDir, "uvx"),
      "#!/bin/sh\nexec '/Applications/Ramulus.app/Contents/Resources/runtimes/bin/uvx' \"$@\"\n",
      { mode: 0o755 },
    );
    chmodSync(join(realBinDir, "uvx"), 0o755);

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const result = stageManagedRuntimes(resDir, {
      platform: "darwin",
      arch: "arm64",
      env: {
        HOME: root,
        PATH: [ramulusShimDir, miseShimDir, wrongArchDir, realBinDir].join(":"),
      },
      requireBundled: true,
      probeVersion: false,
    });
    expect(warnSpy).toHaveBeenCalled();

    expect(result.staged).toEqual(["uv", "rg"]);
    expect(result.missing).toEqual([]);
    for (const name of ["uv", "rg"]) {
      const stagedPath = join(result.binDir, name);
      expect(inspectNativeExecutable(stagedPath)).toEqual({ format: "macho", arches: ["arm64"] });
      expect(detectRuntimeShim(stagedPath).isShim).toBe(false);
    }
    // Bad sibling uvx shim must NOT be copied; a clean relative "$DIR/uv" wrapper is generated instead.
    const uvxText = readFileSync(join(result.binDir, "uvx"), "utf8");
    expect(uvxText).toContain('"$DIR/uv" tool run "$@"');
    expect(uvxText).not.toContain("/Applications/Ramulus.app");
  });

  it("rejects Ramulus shims and wrong-arch binaries in explicit stageRuntimesDir", () => {
    if (process.platform === "win32") return;
    const shimSrc = makeTempDir("ramulus-rt-bad-shim-");
    const resDir = makeTempDir("ramulus-rt-bad-res-");
    writeFileSync(
      join(shimSrc, "uv"),
      `#!/bin/sh\n# ${RAMULUS_RUNTIME_SHIM_MARKER}\nexec '/Applications/Ramulus.app/Contents/Resources/runtimes/bin/uv' "$@"\n`,
      { mode: 0o755 },
    );
    chmodSync(join(shimSrc, "uv"), 0o755);

    expect(() =>
      stageManagedRuntimes(resDir, {
        platform: "darwin",
        arch: "arm64",
        stageRuntimesDir: shimSrc,
        probeVersion: false,
      }),
    ).toThrow(/invalid staged runtime "uv"/);

    const wrongArchSrc = makeTempDir("ramulus-rt-wrong-arch-");
    writeFileSync(join(wrongArchSrc, "uv"), makeFakeElfBuf("x64"), { mode: 0o755 });
    chmodSync(join(wrongArchSrc, "uv"), 0o755);
    expect(() =>
      stageManagedRuntimes(resDir, {
        platform: "linux",
        arch: "arm64",
        stageRuntimesDir: wrongArchSrc,
        probeVersion: false,
      }),
    ).toThrow(/ELF architecture mismatch/);
  });

  it("warns in dev mode when binaries are missing and throws when RAMULUS_REQUIRE_BUNDLED_RUNTIMES=1", () => {
    const emptySrc = makeTempDir("ramulus-rt-empty-");
    const resDir = makeTempDir("ramulus-rt-warn-");
    mkdirSync(emptySrc, { recursive: true });
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    const devResult = stageManagedRuntimes(resDir, {
      platform: "darwin",
      arch: "arm64",
      stageRuntimesDir: emptySrc,
      requireBundled: false,
      probeVersion: false,
    });
    expect(devResult.staged).toEqual([]);
    expect(devResult.missing).toEqual(["uv", "rg"]);
    expect(warnSpy).toHaveBeenCalled();

    expect(() =>
      stageManagedRuntimes(resDir, {
        platform: "darwin",
        arch: "arm64",
        stageRuntimesDir: emptySrc,
        requireBundled: true,
        probeVersion: false,
      }),
    ).toThrow(/RAMULUS_REQUIRE_BUNDLED_RUNTIMES=1/);
  });
  it("verifies packaged Resources integrity and rejects self-looping shims, SHA mismatches, and wrong-arch binaries", () => {
    if (process.platform === "win32") return;
    const resDir = makeTempDir("ramulus-verify-res-");
    const srcDir = makeTempDir("ramulus-verify-src-");

    // Populate minimal valid Resources tree for darwin/arm64
    mkdirSync(join(resDir, "host", "node_modules", "better-sqlite3", "prebuilds"), { recursive: true });
    mkdirSync(join(resDir, "host", "node_modules", "node-pty", "prebuilds", "darwin-arm64"), { recursive: true });
    mkdirSync(join(resDir, "host", "web"), { recursive: true });
    mkdirSync(join(resDir, "cli"), { recursive: true });
    mkdirSync(join(resDir, "builtins", "skills", "ramulus-core"), { recursive: true });
    mkdirSync(join(resDir, "bin"), { recursive: true });

    writeFileSync(join(resDir, "host", "main.mjs"), "export {};\n");
    writeFileSync(join(resDir, "host", "supervisor.mjs"), "export {};\n");
    writeFileSync(join(resDir, "host", "wal-checkpoint-worker.mjs"), "export {};\n");
    writeFileSync(join(resDir, "host", "pty-holder.mjs"), "export {};\n");
    writeFileSync(join(resDir, "host", "agent-holder.mjs"), "export {};\n");
    writeFileSync(join(resDir, "host", "package.json"), '{"type":"module"}\n');
    writeFileSync(join(resDir, "host", "build-manifest.json"), '{"schemaVersion":1}\n');
    writeFileSync(join(resDir, "host", "node_modules", "better-sqlite3", "package.json"), "{}\n");
    writeFileSync(join(resDir, "host", "node_modules", "better-sqlite3", "prebuilds", "darwin-arm64.node"), "addon");
    writeFileSync(join(resDir, "host", "node_modules", "node-pty", "package.json"), "{}\n");
    writeFileSync(join(resDir, "host", "node_modules", "node-pty", "prebuilds", "darwin-arm64", "pty.node"), "addon");
    const spawnHelper = join(resDir, "host", "node_modules", "node-pty", "prebuilds", "darwin-arm64", "spawn-helper");
    writeFileSync(spawnHelper, makeFakeMachOBuf("arm64"), { mode: 0o755 });
    chmodSync(spawnHelper, 0o755);
    writeFileSync(join(resDir, "host", "web", "index.html"), "<!doctype html>\n");
    writeFileSync(join(resDir, "cli", "main.mjs"), "export {};\n");
    writeFileSync(join(resDir, "builtins", "skills", "ramulus-core", "SKILL.md"), "# core\n");
    const computerBin = join(resDir, "bin", "ramulus-computer");
    writeFileSync(computerBin, makeFakeMachOBuf("arm64"), { mode: 0o755 });
    chmodSync(computerBin, 0o755);

    for (const name of ["uv", "rg"]) {
      const p = join(srcDir, name);
      writeFileSync(p, makeFakeMachOBuf("arm64"), { mode: 0o755 });
      chmodSync(p, 0o755);
    }
    stageManagedRuntimes(resDir, {
      platform: "darwin",
      arch: "arm64",
      stageRuntimesDir: srcDir,
      requireBundled: true,
      probeVersion: false,
    });

    expect(validateNativeBinaryForTarget(join(resDir, "runtimes", "bin", "uv"), "darwin", "arm64").ok).toBe(true);
    expect(() =>
      verifyPackagedResources(resDir, {
        platform: "darwin",
        arch: "arm64",
        requireComputer: true,
        requireRuntimes: true,
        requireWeb: true,
      }),
    ).not.toThrow();

    // Arch mismatch fails loudly (e.g. packaging arm64 binaries for x64)
    expect(() =>
      verifyPackagedResources(resDir, {
        platform: "darwin",
        arch: "x64",
        requireComputer: true,
        requireRuntimes: true,
      }),
    ).toThrow(/Mach-O architecture mismatch/);

    // Self-referencing shim fails loudly even if manifest SHA-256 is rewritten to match
    const uvPath = join(resDir, "runtimes", "bin", "uv");
    const selfLoop = "#!/bin/sh\nexec '/Applications/Ramulus.app/Contents/Resources/runtimes/bin/uv' \"$@\"\n";
    writeFileSync(uvPath, selfLoop, { mode: 0o755 });
    chmodSync(uvPath, 0o755);
    const manifestPath = join(resDir, "runtimes", "manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as StagedRuntimesManifest;
    if (manifest.runtimes.uv) {
      manifest.runtimes.uv.sha256 = createHash("sha256").update(selfLoop).digest("hex");
    }
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
    expect(() =>
      verifyPackagedResources(resDir, {
        platform: "darwin",
        arch: "arm64",
        requireRuntimes: true,
      }),
    ).toThrow(/forwarding\/self-loop shim/);
  });
});

describe("stageBuiltinsCatalog", () => {
  it("stages the built-in catalog and Video Studio references in Resources/builtins", () => {
    const resDir = makeTempDir("ramulus-builtins-res-");
    const stagedDir = stageBuiltinsCatalog(resDir);

    const listDirs = (sub: string, root = stagedDir) =>
      readdirSync(join(root, sub), { withFileTypes: true })
        .filter((d) => d.isDirectory() && !d.name.startsWith("."))
        .map((d) => d.name)
        .sort();

    const skills = listDirs("skills");
    expect(skills).toEqual(listDirs("skills", join(import.meta.dirname, "../../../../builtins")));
    expect(skills).toContain("ramulus-settings");
    expect(skills).toContain("ramulus-video-studio");
    for (const page of ["timeline.md", "production.md"]) {
      expect(existsSync(join(stagedDir, "skills", "ramulus-video-studio", "references", page))).toBe(true);
    }
    expect(skills).toContain("ramulus-browser");
    expect(skills).toContain("ramulus-computer-live");
    expect(skills).toContain("ramulus-history");
    expect(skills).toContain("ramulus-companion-main");
    expect(skills).toContain("ramulus-companion-worker");
    expect(skills).toContain("ramulus-companion-delegate");
    for (const s of skills) expect(existsSync(join(stagedDir, "skills", s, "SKILL.md"))).toBe(true);

    const profiles = listDirs("profiles");
    expect(profiles).toEqual(["builder", "coordinator", "researcher", "reviewer", "writer"]);
    for (const p of profiles) expect(existsSync(join(stagedDir, "profiles", p, "PROFILE.md"))).toBe(true);

    const suites = listDirs("suites");
    expect(suites).toEqual([
      "bakeoff",
      "council",
      "cross-host",
      "goal-driven",
      "parallel-fanout",
      "pipeline",
      "spec-driven",
    ]);
    for (const s of suites) {
      expect(existsSync(join(stagedDir, "suites", s, "SUITE.md"))).toBe(true);
      expect(existsSync(join(stagedDir, "suites", s, "orchestration.yaml"))).toBe(true);
    }

    const topics = readdirSync(join(stagedDir, "topics"))
      .filter((f) => f.endsWith(".md"))
      .sort();
    expect(topics).toHaveLength(9);
    // Compiled-in native Rust skill pack stays out of runtime resources/builtins/
    expect(existsSync(join(stagedDir, "native"))).toBe(false);
  });
});

describe("rebrandMacAppBundle", () => {
  it("renames outer Electron executable, all four Helper apps/binaries, and plist identity keys", () => {
    const root = makeTempDir("ramulus-rebrand-app-");
    const appPath = join(root, "Ramulus.app");
    const emptyPlist =
      '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict></dict></plist>\n';

    mkdirSync(join(appPath, "Contents/MacOS"), { recursive: true });
    writeFileSync(join(appPath, "Contents/MacOS/Electron"), "main-bin");
    writeFileSync(join(appPath, "Contents/Info.plist"), emptyPlist);

    const helperSuffixes = ["", " (GPU)", " (Plugin)", " (Renderer)"];
    for (const suffix of helperSuffixes) {
      const name = `Electron Helper${suffix}`;
      const helperDir = join(appPath, "Contents/Frameworks", `${name}.app`, "Contents");
      mkdirSync(join(helperDir, "MacOS"), { recursive: true });
      writeFileSync(join(helperDir, "MacOS", name), `helper-${suffix}`);
      writeFileSync(join(helperDir, "Info.plist"), emptyPlist);
    }

    const recorded = new Map<string, Record<string, string>>();
    const mockSetPlist = (plistPath: string, key: string, value: string) => {
      const entry = recorded.get(plistPath) ?? {};
      entry[key] = value;
      recorded.set(plistPath, entry);
    };

    rebrandMacAppBundle(appPath, {
      appName: "Ramulus",
      bundleId: "dev.ramulus.desktop",
      version: "0.2.0",
      ...(process.platform === "darwin" ? {} : { setPlistString: mockSetPlist }),
    });

    expect(existsSync(join(appPath, "Contents/MacOS/Electron"))).toBe(false);
    expect(existsSync(join(appPath, "Contents/MacOS/Ramulus"))).toBe(true);

    const readPlistJson = (plistPath: string): Record<string, string> => {
      if (process.platform !== "darwin") return recorded.get(plistPath) ?? {};
      const raw = execFileSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", plistPath], { encoding: "utf8" });
      return JSON.parse(raw) as Record<string, string>;
    };

    const outerPlist = readPlistJson(join(appPath, "Contents/Info.plist"));
    expect(outerPlist).toMatchObject({
      CFBundleIdentifier: "dev.ramulus.desktop",
      CFBundleName: "Ramulus",
      CFBundleDisplayName: "Ramulus",
      CFBundleExecutable: "Ramulus",
      CFBundleShortVersionString: "0.2.0",
      CFBundleVersion: "0.2.0",
    });

    const expectedHelpers = [
      { suffix: "", id: "dev.ramulus.desktop.helper" },
      { suffix: " (GPU)", id: "dev.ramulus.desktop.helper.GPU" },
      { suffix: " (Plugin)", id: "dev.ramulus.desktop.helper.Plugin" },
      { suffix: " (Renderer)", id: "dev.ramulus.desktop.helper.Renderer" },
    ];
    for (const helper of expectedHelpers) {
      const oldApp = join(appPath, "Contents/Frameworks", `Electron Helper${helper.suffix}.app`);
      const newName = `Ramulus Helper${helper.suffix}`;
      const newApp = join(appPath, "Contents/Frameworks", `${newName}.app`);
      expect(existsSync(oldApp)).toBe(false);
      expect(existsSync(newApp)).toBe(true);
      expect(existsSync(join(newApp, "Contents/MacOS", newName))).toBe(true);
      expect(readPlistJson(join(newApp, "Contents/Info.plist"))).toMatchObject({
        CFBundleIdentifier: helper.id,
        CFBundleName: newName,
        CFBundleDisplayName: newName,
        CFBundleExecutable: newName,
      });
    }
  });
});

describe("verifyPackagedResources self-contained JS bundles", () => {
  it("skips electron-builder dependency collection only for complete, self-contained Desktop bundles", () => {
    const appDir = makeTempDir("ramulus-desktop-");
    const out = join(appDir, "out");
    for (const dir of ["main", "preload", "renderer"]) mkdirSync(join(out, dir), { recursive: true });
    writeFileSync(join(out, "main/index.js"), 'import { app } from "electron";');
    writeFileSync(join(out, "preload/index.cjs"), 'require("electron");');
    expect(() => beforeBuild({ appDir })).toThrow(/renderer\/index.html/);
    writeFileSync(join(out, "renderer/index.html"), "<!doctype html>");
    expect(beforeBuild({ appDir })).toBe(false);
    writeFileSync(join(out, "main/index.js"), 'await import("electron-updater");');
    expect(() => beforeBuild({ appDir })).toThrow(/electron-updater/);
  });

  it("rejects unbundled workspace package imports left in Resources/app/out/main or preload", async () => {
    const { verifySelfContainedElectronEntries, verifySelfContainedJsBundle } = await import(
      "../../scripts/verify-packaged-host.mjs"
    );
    const appOut = makeTempDir("ramulus-app-out-");
    mkdirSync(join(appOut, "main"), { recursive: true });
    mkdirSync(join(appOut, "preload"), { recursive: true });
    writeFileSync(
      join(appOut, "main/index.js"),
      'import { app } from "electron";\nimport {\n  readFileSync,\n} from "node:fs";\nimport "./chunk.js";\nconst x = obj.require("not-a-bare-require");\nvoid x;\n',
    );
    writeFileSync(join(appOut, "preload/index.cjs"), 'const { contextBridge } = require("electron");\n');
    expect(() => verifySelfContainedElectronEntries(appOut)).not.toThrow();

    writeFileSync(
      join(appOut, "main/index.js"),
      'import { app } from "electron";\nimport { negotiateLocale } from "@ramulus/i18n/runtime";\n',
    );
    expect(() => verifySelfContainedElectronEntries(appOut)).toThrow(/@ramulus\/i18n\/runtime/);

    // Minified esbuild output omits spaces around `{...}` and `from"..."`.
    writeFileSync(
      join(appOut, "main/index.js"),
      'import{app as N}from"electron";import{negotiateLocale as e}from"@ramulus/i18n/runtime";void[N,e];',
    );
    expect(() => verifySelfContainedElectronEntries(appOut)).toThrow(/@ramulus\/i18n\/runtime/);
    writeFileSync(
      join(appOut, "main/index.js"),
      'import*as c from"@ramulus/core";import x from"@ramulus/client";import"@ramulus/side";void[c,x];',
    );
    expect(() => verifySelfContainedElectronEntries(appOut)).toThrow(
      /@ramulus\/core[\s\S]*@ramulus\/client[\s\S]*@ramulus\/side/,
    );

    // Verify Host allows only native addons (`better-sqlite3`, `node-pty`) and CLI/supervisor allow zero external packages.
    const hostDir = makeTempDir("ramulus-host-bundle-");
    writeFileSync(
      join(hostDir, "main.mjs"),
      'import Database from "better-sqlite3";\nimport * as pty from "node-pty";\nimport { readFileSync } from "node:fs";\nvoid [Database, pty, readFileSync];\n',
    );
    expect(() =>
      verifySelfContainedJsBundle(join(hostDir, "main.mjs"), {
        label: "Host",
        allowedExternals: ["better-sqlite3", "node-pty"],
      }),
    ).not.toThrow();

    writeFileSync(join(hostDir, "main.mjs"), 'import { foo } from "@ramulus/core";\nvoid foo;\n');
    expect(() =>
      verifySelfContainedJsBundle(join(hostDir, "main.mjs"), {
        label: "Host",
        allowedExternals: ["better-sqlite3", "node-pty"],
      }),
    ).toThrow(/@ramulus\/core/);

    const cliDir = makeTempDir("ramulus-cli-bundle-");
    mkdirSync(join(cliDir, "chunks"), { recursive: true });
    writeFileSync(join(cliDir, "main.mjs"), 'import "./chunks/host.mjs";\n');
    writeFileSync(join(cliDir, "chunks/host.mjs"), 'import { readFileSync } from "node:fs";\nvoid readFileSync;\n');
    expect(() => verifySelfContainedJsBundle(cliDir, { label: "CLI" })).not.toThrow();

    writeFileSync(join(cliDir, "chunks/host.mjs"), 'import { x } from "@ramulus/host-service";\nvoid x;\n');
    expect(() => verifySelfContainedJsBundle(cliDir, { label: "CLI" })).toThrow(/@ramulus\/host-service/);
  });

  it("verifies the bundled supervisor, WAL checkpoint worker, and CLI chunks", () => {
    if (process.platform === "win32") return;
    const resDir = makeTempDir("ramulus-verify-selfcontained-");
    mkdirSync(join(resDir, "host", "node_modules", "better-sqlite3", "prebuilds"), { recursive: true });
    mkdirSync(join(resDir, "host", "node_modules", "node-pty", "prebuilds", "darwin-arm64"), { recursive: true });
    mkdirSync(join(resDir, "cli", "chunks"), { recursive: true });
    mkdirSync(join(resDir, "builtins", "skills", "ramulus-core"), { recursive: true });
    writeFileSync(join(resDir, "host", "main.mjs"), 'import Database from "better-sqlite3";\nvoid Database;\n');
    writeFileSync(join(resDir, "host", "package.json"), '{"type":"module"}\n');
    writeFileSync(join(resDir, "host", "build-manifest.json"), '{"schemaVersion":1}\n');
    writeFileSync(join(resDir, "host", "node_modules", "better-sqlite3", "package.json"), "{}\n");
    writeFileSync(join(resDir, "host", "node_modules", "better-sqlite3", "prebuilds", "darwin-arm64.node"), "addon");
    writeFileSync(join(resDir, "host", "node_modules", "node-pty", "package.json"), "{}\n");
    writeFileSync(join(resDir, "host", "node_modules", "node-pty", "prebuilds", "darwin-arm64", "pty.node"), "addon");
    writeFileSync(join(resDir, "cli", "main.mjs"), 'import "./chunks/host.mjs";\n');
    writeFileSync(join(resDir, "cli", "chunks", "host.mjs"), "export {};\n");
    writeFileSync(join(resDir, "builtins", "skills", "ramulus-core", "SKILL.md"), "# core\n");

    // Missing supervisor.mjs must fail
    expect(() => verifyPackagedResources(resDir, { platform: "darwin", arch: "arm64" })).toThrow(/supervisor entry/i);

    // Unbundled import inside supervisor.mjs must fail
    writeFileSync(join(resDir, "host", "supervisor.mjs"), 'import { x } from "@ramulus/core";\nvoid x;\n');
    expect(() => verifyPackagedResources(resDir, { platform: "darwin", arch: "arm64" })).toThrow(/@ramulus\/core/);

    writeFileSync(join(resDir, "host", "supervisor.mjs"), 'import { spawn } from "node:child_process";\nvoid spawn;\n');
    expect(() => verifyPackagedResources(resDir, { platform: "darwin", arch: "arm64" })).toThrow(
      /WAL checkpoint worker/i,
    );

    const walWorker = join(resDir, "host", "wal-checkpoint-worker.mjs");
    writeFileSync(walWorker, 'import { x } from "@ramulus/core";\nvoid x;\n');
    expect(() => verifyPackagedResources(resDir, { platform: "darwin", arch: "arm64" })).toThrow(/@ramulus\/core/);

    writeFileSync(walWorker, 'import Database from "better-sqlite3";\nvoid Database;\n');
    expect(() => verifyPackagedResources(resDir, { platform: "darwin", arch: "arm64" })).toThrow(/PTY holder/i);

    const ptyHolder = join(resDir, "host", "pty-holder.mjs");
    writeFileSync(ptyHolder, 'import { x } from "@ramulus/core";\nvoid x;\n');
    expect(() => verifyPackagedResources(resDir, { platform: "darwin", arch: "arm64" })).toThrow(/@ramulus\/core/);

    writeFileSync(ptyHolder, 'import pty from "node-pty";\nvoid pty;\n');
    expect(() => verifyPackagedResources(resDir, { platform: "darwin", arch: "arm64" })).toThrow(/Agent holder/i);

    const agentHolder = join(resDir, "host", "agent-holder.mjs");
    writeFileSync(agentHolder, 'import { x } from "@ramulus/core";\nvoid x;\n');
    expect(() => verifyPackagedResources(resDir, { platform: "darwin", arch: "arm64" })).toThrow(/@ramulus\/core/);

    writeFileSync(agentHolder, "export {};\n");
    expect(() => verifyPackagedResources(resDir, { platform: "darwin", arch: "arm64" })).not.toThrow();

    // Unbundled import inside cli chunk must fail
    writeFileSync(
      join(resDir, "cli", "chunks", "host.mjs"),
      'import { createLocalHostControl } from "@ramulus/host-service";\nvoid createLocalHostControl;\n',
    );
    expect(() => verifyPackagedResources(resDir, { platform: "darwin", arch: "arm64" })).toThrow(
      /@ramulus\/host-service/,
    );
  });
});
