// Disk-backed full-directory Skill store under `<dataDir>/library/skills/<name>/`.
// Preserves scripts, assets, templates, code.js, and binaries alongside SKILL.md,
// supports symlinked local directories, safe file editing, and Hand Over / Put Back.
import { createHash, randomUUID } from "node:crypto";
import {
  cpSync,
  type Dirent,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import type {
  LibraryEntry,
  LibrarySkill,
  SkillFileChange,
  SkillFileContent,
  SkillFileList,
  SkillFileResult,
  SkillFileSummary,
} from "@ramulus/core";
import { computeTreeDigest, parseFrontmatter } from "@ramulus/profile";

const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_SKILL_FILES = 500;
const MAX_SKILL_BYTES = 32 * 1024 * 1024;
const MAX_EDITABLE_FILE_BYTES = 512 * 1024;

const IGNORED_INSTALL_NAMES = new Set([
  ".git",
  ".DS_Store",
  "Thumbs.db",
  "node_modules",
  ".venv",
  "venv",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lockb",
  "uv.lock",
  "Cargo.lock",
]);

const BINARY_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".ico",
  ".icns",
  ".pdf",
  ".zip",
  ".tar",
  ".gz",
  ".tgz",
  ".7z",
  ".woff",
  ".woff2",
  ".ttf",
  ".otf",
  ".eot",
  ".mp3",
  ".mp4",
  ".mov",
  ".wav",
  ".ogg",
  ".webm",
  ".wasm",
  ".exe",
  ".dll",
  ".so",
  ".dylib",
  ".pyc",
  ".pyo",
  ".class",
  ".jar",
  ".sqlite",
  ".db",
]);

export function shouldIgnoreSkillInstallEntry(name: string): boolean {
  if (IGNORED_INSTALL_NAMES.has(name)) return true;
  if (name.endsWith(".pyc") || name.endsWith(".pyo")) return true;
  return false;
}

function assertSafeSlug(name: string): string {
  const clean = name.trim();
  if (!SLUG_RE.test(clean)) {
    throw new Error(`Invalid skill name: ${name}`);
  }
  return clean;
}

export function assertSafeSkillRelPath(relPath: string): string {
  const normalized = relPath.replace(/\\/g, "/").replace(/^\/+/, "").trim();
  if (!normalized || normalized.includes("\0")) {
    throw new Error("Invalid relative file path");
  }
  const parts = normalized.split("/");
  for (const part of parts) {
    if (!part || part === "." || part === "..") {
      throw new Error(`Unsafe relative path: ${relPath}`);
    }
  }
  return parts.join("/");
}

function isLikelyBinaryBuffer(buf: Buffer, filePath: string): boolean {
  if (BINARY_EXTENSIONS.has(extname(filePath).toLowerCase())) return true;
  const checkLen = Math.min(buf.length, 8192);
  for (let i = 0; i < checkLen; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function sha256Hex(content: Buffer | string): string {
  return createHash("sha256").update(content).digest("hex");
}

function atomicWriteFile(filePath: string, content: string | Buffer, createOnly = false): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, content);
    if (createOnly) {
      linkSync(tmp, filePath);
      unlinkSync(tmp);
    } else renameSync(tmp, filePath);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      // ignore
    }
    throw err;
  }
}

// The Skill root may itself be linked. Mutations inside it must stay in that root.
function editablePath(root: string, safeRel: string) {
  let full = root;
  for (const part of safeRel.split("/")) {
    full = resolve(full, part);
    if (!full.startsWith(`${root}${sep}`) || lstatSync(full, { throwIfNoEntry: false })?.isSymbolicLink())
      throw new Error("Skill edits require a regular path inside the Skill directory");
  }
  return full;
}

function renderSkillMarkdown(skill: LibrarySkill): string {
  const frontLines = [
    `name: ${skill.name}`,
    `description: ${JSON.stringify(skill.description)}`,
    ...(skill.disableModelInvocation ? [`disable-model-invocation: true`] : []),
    ...(skill.userInvocable === false ? [`user-invocable: false`] : []),
    ...(skill.argumentHint ? [`argument-hint: ${JSON.stringify(skill.argumentHint)}`] : []),
  ];
  return `---\n${frontLines.join("\n")}\n---\n\n${skill.text.trim()}\n`;
}

function rewriteSkillFrontmatterName(rawSkillMd: string, newName: string): string {
  const parsed = parseFrontmatter(rawSkillMd);
  if (!rawSkillMd.startsWith("---")) {
    return `---\nname: ${newName}\n---\n\n${rawSkillMd.trim()}\n`;
  }
  const endIdx = rawSkillMd.indexOf("\n---", 3);
  if (endIdx < 0) return rawSkillMd;
  const front = rawSkillMd.slice(4, endIdx);
  const body = rawSkillMd.slice(endIdx + 4).replace(/^\r?\n/, "");
  const lines = front.split(/\r?\n/);
  let replaced = false;
  const nextLines = lines.map((line) => {
    if (/^\s*name\s*:/i.test(line)) {
      replaced = true;
      return `name: ${newName}`;
    }
    return line;
  });
  if (!replaced) nextLines.unshift(`name: ${newName}`);
  void parsed;
  return `---\n${nextLines.join("\n")}\n---\n\n${body}`;
}

/**
 * Recursively copies a skill directory while filtering install noise (node_modules, .venv, lockfiles)
 * and rejecting symlinks that escape `srcDir`.
 */
export function copySkillDirFiltered(
  srcDir: string,
  destDir: string,
  options: { maxFiles?: number; maxBytes?: number } = {},
): { fileCount: number; totalBytes: number } {
  const rootReal = realpathSync(srcDir);
  const maxFiles = options.maxFiles ?? MAX_SKILL_FILES;
  const maxBytes = options.maxBytes ?? MAX_SKILL_BYTES;
  let fileCount = 0;
  let totalBytes = 0;

  const copyWalk = (curSrc: string, curDst: string) => {
    mkdirSync(curDst, { recursive: true });
    let entries: Dirent[];
    try {
      entries = readdirSync(curSrc, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (shouldIgnoreSkillInstallEntry(entry.name)) continue;
      const srcPath = join(curSrc, entry.name);
      const dstPath = join(curDst, entry.name);
      const lst = lstatSync(srcPath);
      if (lst.isSymbolicLink()) {
        let targetReal: string;
        try {
          targetReal = realpathSync(srcPath);
        } catch {
          continue;
        }
        if (targetReal !== rootReal && !targetReal.startsWith(`${rootReal}${sep}`)) {
          continue; // drop escaping symlinks safely
        }
        const st = statSync(targetReal);
        if (st.isDirectory()) {
          copyWalk(targetReal, dstPath);
        } else if (st.isFile()) {
          fileCount++;
          totalBytes += st.size;
          if (fileCount > maxFiles || totalBytes > maxBytes) {
            throw new Error(`Skill directory exceeds size limits (${maxFiles} files / ${maxBytes} bytes)`);
          }
          writeFileSync(dstPath, readFileSync(targetReal));
        }
        continue;
      }
      if (lst.isDirectory()) {
        copyWalk(srcPath, dstPath);
      } else if (lst.isFile()) {
        fileCount++;
        totalBytes += lst.size;
        if (fileCount > maxFiles || totalBytes > maxBytes) {
          throw new Error(`Skill directory exceeds size limits (${maxFiles} files / ${maxBytes} bytes)`);
        }
        writeFileSync(dstPath, readFileSync(srcPath));
      }
    }
  };

  copyWalk(rootReal, destDir);
  return { fileCount, totalBytes };
}

export function walkSkillDirFiles(rootDir: string): SkillFileSummary[] {
  if (!existsSync(rootDir)) return [];
  const results: SkillFileSummary[] = [];
  let rootReal: string;
  try {
    rootReal = realpathSync(rootDir);
  } catch {
    return [];
  }

  const visit = (dir: string) => {
    if (results.length >= MAX_SKILL_FILES) return;
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (shouldIgnoreSkillInstallEntry(entry.name)) continue;
      const full = join(dir, entry.name);
      let st: ReturnType<typeof statSync>;
      try {
        st = statSync(full);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        visit(full);
      } else if (st.isFile()) {
        const rel = relative(rootReal, full).split(sep).join("/");
        let binary = BINARY_EXTENSIONS.has(extname(full).toLowerCase());
        if (!binary && st.size <= MAX_EDITABLE_FILE_BYTES) {
          try {
            const sample = readFileSync(full);
            binary = isLikelyBinaryBuffer(sample, full);
          } catch {
            binary = true;
          }
        }
        results.push({
          path: rel,
          size: st.size,
          mtimeMs: Math.round(st.mtimeMs),
          editable: !binary && st.size <= MAX_EDITABLE_FILE_BYTES,
          binary,
        });
      }
    }
  };

  visit(rootReal);
  results.sort((a, b) => {
    if (a.path === "SKILL.md") return -1;
    if (b.path === "SKILL.md") return 1;
    return a.path.localeCompare(b.path);
  });
  return results;
}

export function computeSkillDirDigest(rootDir: string): string {
  const files = walkSkillDirFiles(rootDir);
  const hash = createHash("sha256");
  for (const f of files) {
    if (f.path === "manifest.json") continue;
    hash.update(f.path);
    hash.update("\0");
    try {
      hash.update(readFileSync(join(rootDir, f.path)));
    } catch {
      // skip unreadable file
    }
    hash.update("\0");
  }
  return `sha256:${hash.digest("hex")}`;
}

export function extractSkillMetadataFromDir(
  dir: string,
  fallback: Partial<Pick<LibrarySkill, "name" | "description" | "version" | "routerPolicy" | "linkedDir">> = {},
): LibrarySkill {
  const skillMdPath = join(dir, "SKILL.md");
  const raw = existsSync(skillMdPath) ? readFileSync(skillMdPath, "utf8") : "";
  const parsed = parseFrontmatter(raw);
  const fm = parsed.data;
  const rawName = typeof fm.name === "string" && fm.name.trim() ? fm.name.trim() : (fallback.name ?? "skill");
  const slug =
    rawName
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 64) || "skill";
  const description = (typeof fm.description === "string" && fm.description.trim()) || fallback.description || slug;
  const body = parsed.body.trim() || raw.trim() || `# ${slug}`;

  const files = walkSkillDirFiles(dir);
  const references: Record<string, string> = {};
  const assetFiles: string[] = [];
  let hasCode = false;

  for (const f of files) {
    if (f.path === "SKILL.md" || f.path === "manifest.json") continue;
    assetFiles.push(f.path);
    if (f.path === "code.js") hasCode = true;
    if (f.path.startsWith("references/") && f.path.endsWith(".md") && !f.binary && f.size <= 65_536) {
      const refRel = f.path.slice("references/".length);
      if (/^[a-z0-9][a-z0-9_-]*(?:\/[a-z0-9][a-z0-9_-]*)*\.md$/i.test(refRel)) {
        try {
          references[refRel] = readFileSync(join(dir, f.path), "utf8");
        } catch {
          // ignore
        }
      }
    }
  }

  const digest = computeTreeDigest({ "SKILL.md": body, ...references });
  const disableModelInvocation =
    fm["disable-model-invocation"] === true || fm["disable-model-invocation"] === "true" || undefined;
  const userInvocable = fm["user-invocable"] === false || fm["user-invocable"] === "false" ? false : undefined;
  const argumentHint =
    typeof fm["argument-hint"] === "string" && fm["argument-hint"].trim()
      ? fm["argument-hint"].trim().slice(0, 160)
      : undefined;

  return {
    kind: "skill",
    name: slug,
    description: description.slice(0, 1024),
    text: body.slice(0, 32_768),
    ...(Object.keys(references).length ? { references } : {}),
    version: (typeof fm.version === "string" && fm.version.trim()) || fallback.version || "1.0.0",
    digest,
    source: "library",
    ...(fallback.routerPolicy ? { routerPolicy: fallback.routerPolicy } : {}),
    ...(disableModelInvocation ? { disableModelInvocation: true } : {}),
    ...(userInvocable === false ? { userInvocable: false } : {}),
    ...(argumentHint ? { argumentHint } : {}),
    ...(fallback.linkedDir ? { linkedDir: fallback.linkedDir } : {}),
    ...(hasCode ? { hasCode: true } : {}),
    ...(assetFiles.length ? { assetFiles: assetFiles.slice(0, 256) } : {}),
  };
}

export class SkillStoreService {
  readonly #rootDir: string;

  constructor(dataDir: string) {
    this.#rootDir = join(dataDir, "library", "skills");
  }

  get rootDir(): string {
    return this.#rootDir;
  }

  skillDirPath(name: string): string {
    return join(this.#rootDir, assertSafeSlug(name));
  }

  exists(name: string): boolean {
    try {
      const p = this.skillDirPath(name);
      return existsSync(p);
    } catch {
      return false;
    }
  }

  linkedTarget(name: string): string | null {
    const p = this.skillDirPath(name);
    try {
      const st = lstatSync(p);
      if (!st.isSymbolicLink()) return null;
      return readlinkSync(p);
    } catch {
      return null;
    }
  }

  /**
   * Ensures `<dataDir>/library/skills/<name>/` exists on disk.
   * For symlinked local directories, verifies the symlink; for DB-backed skills, writes SKILL.md & references
   * without disturbing any existing scripts/assets/code.js files.
   */
  ensureMaterialized(skill: LibrarySkill): string {
    const targetDir = this.skillDirPath(skill.name);
    mkdirSync(this.#rootDir, { recursive: true });

    if (skill.linkedDir) {
      this.#requireExistingDirectory(skill);
      const absLinked = resolve(skill.linkedDir);
      if (existsSync(absLinked)) {
        try {
          const st = lstatSync(targetDir);
          if (st.isSymbolicLink() && resolve(dirname(targetDir), readlinkSync(targetDir)) === absLinked) {
            return targetDir;
          }
          rmSync(targetDir, { recursive: true, force: true });
        } catch {
          // not existing
        }
        symlinkSync(absLinked, targetDir, process.platform === "win32" ? "junction" : "dir");
        return targetDir;
      }
    }

    if (!existsSync(join(targetDir, "SKILL.md"))) {
      this.syncFromResource(skill);
    }
    return targetDir;
  }

  /** Updates SKILL.md and references in the disk store while preserving scripts/, assets/, code.js, etc. */
  syncFromResource(skill: LibrarySkill): { dirPath: string; hasCode: boolean; assetFiles: string[] } {
    const targetDir = this.skillDirPath(skill.name);
    mkdirSync(this.#rootDir, { recursive: true });

    if (skill.linkedDir) {
      this.ensureMaterialized(skill);
      const scanned = this.scanAssets(skill.name);
      return { dirPath: targetDir, ...scanned };
    }

    mkdirSync(targetDir, { recursive: true });
    atomicWriteFile(join(targetDir, "SKILL.md"), renderSkillMarkdown(skill));

    if (skill.references) {
      const refsDir = join(targetDir, "references");
      for (const [rel, body] of Object.entries(skill.references)) {
        const safeRel = assertSafeSkillRelPath(rel);
        atomicWriteFile(join(refsDir, safeRel), `${body.trim()}\n`);
      }
    }

    const scanned = this.scanAssets(skill.name);
    return { dirPath: targetDir, ...scanned };
  }

  /** Installs a full directory into the Skill store (copied cleanly or symlinked if `link: true`). */
  installDirectory(
    name: string,
    srcDir: string,
    options: { link?: boolean; rewriteName?: string } = {},
  ): { dirPath: string; hasCode: boolean; assetFiles: string[]; dirDigest: string } {
    const slug = assertSafeSlug(name);
    const absSrc = resolve(srcDir);
    if (!existsSync(absSrc) || !statSync(absSrc).isDirectory()) {
      throw new Error(`Skill source directory not found: ${srcDir}`);
    }
    mkdirSync(this.#rootDir, { recursive: true });
    const targetDir = join(this.#rootDir, slug);

    if (options.link) {
      try {
        const st = lstatSync(targetDir);
        if (st.isSymbolicLink()) unlinkSync(targetDir);
        else rmSync(targetDir, { recursive: true, force: true });
      } catch {
        // does not exist
      }
      symlinkSync(absSrc, targetDir, process.platform === "win32" ? "junction" : "dir");
      const scanned = this.scanAssets(slug);
      return { dirPath: targetDir, ...scanned, dirDigest: computeSkillDirDigest(targetDir) };
    }

    const staging = join(this.#rootDir, `.staging-${slug}-${randomUUID()}`);
    try {
      copySkillDirFiltered(absSrc, staging);
      if (options.rewriteName) {
        const mdPath = join(staging, "SKILL.md");
        if (existsSync(mdPath)) {
          const rewritten = rewriteSkillFrontmatterName(readFileSync(mdPath, "utf8"), options.rewriteName);
          writeFileSync(mdPath, rewritten, "utf8");
        }
      }
      // Atomic swap
      let backupOld: string | null = null;
      if (existsSync(targetDir)) {
        const lst = lstatSync(targetDir);
        if (lst.isSymbolicLink()) {
          unlinkSync(targetDir);
        } else {
          backupOld = join(this.#rootDir, `.old-${slug}-${randomUUID()}`);
          renameSync(targetDir, backupOld);
        }
      }
      renameSync(staging, targetDir);
      if (backupOld) rmSync(backupOld, { recursive: true, force: true });
    } catch (err) {
      rmSync(staging, { recursive: true, force: true });
      throw err;
    }

    const scanned = this.scanAssets(slug);
    return { dirPath: targetDir, ...scanned, dirDigest: computeSkillDirDigest(targetDir) };
  }

  /** Hands over a native skill folder into Ramulus's Skill store (copies safely then removes original). */
  moveFromNative(
    name: string,
    nativeDir: string,
  ): { dirPath: string; hasCode: boolean; assetFiles: string[]; dirDigest: string } {
    const absNative = resolve(nativeDir);
    const installed = this.installDirectory(name, absNative, { link: false });
    // Remove original folder only after full copy succeeded
    try {
      const lst = lstatSync(absNative);
      if (lst.isSymbolicLink()) unlinkSync(absNative);
      else rmSync(absNative, { recursive: true, force: true });
    } catch {
      // best-effort remove
    }
    return installed;
  }

  /**
   * Puts a managed skill folder back to its `homeOrigin` path when the user removes it from Library.
   * Refuses to overwrite a non-symlink real folder already sitting at `destPath`.
   */
  putBackToNative(name: string, destPath: string): { restored: boolean; reason?: string } {
    const srcDir = this.skillDirPath(name);
    if (!existsSync(srcDir)) return { restored: false, reason: "Skill directory not found in store" };
    const absDest = resolve(destPath);
    if (existsSync(absDest)) {
      const lst = lstatSync(absDest);
      if (lst.isSymbolicLink()) {
        unlinkSync(absDest);
      } else {
        return { restored: false, reason: `Destination already exists: ${absDest}` };
      }
    }
    mkdirSync(dirname(absDest), { recursive: true });
    try {
      const srcLst = lstatSync(srcDir);
      if (srcLst.isSymbolicLink()) {
        const real = realpathSync(srcDir);
        cpSync(real, absDest, { recursive: true });
        unlinkSync(srcDir);
      } else {
        try {
          renameSync(srcDir, absDest);
        } catch {
          copySkillDirFiltered(srcDir, absDest);
          rmSync(srcDir, { recursive: true, force: true });
        }
      }
      return { restored: true };
    } catch (err) {
      return { restored: false, reason: err instanceof Error ? err.message : String(err) };
    }
  }

  removeSkillDir(name: string): void {
    try {
      const targetDir = this.skillDirPath(name);
      const lst = lstatSync(targetDir);
      if (lst.isSymbolicLink()) {
        unlinkSync(targetDir);
      } else {
        rmSync(targetDir, { recursive: true, force: true });
      }
    } catch {
      // already absent
    }
  }

  scanAssets(name: string): { hasCode: boolean; assetFiles: string[] } {
    const dir = this.skillDirPath(name);
    const files = walkSkillDirFiles(dir);
    const assetFiles: string[] = [];
    let hasCode = false;
    for (const f of files) {
      if (f.path === "SKILL.md" || f.path === "manifest.json") continue;
      assetFiles.push(f.path);
      if (f.path === "code.js") hasCode = true;
    }
    return { hasCode, assetFiles: assetFiles.slice(0, 256) };
  }

  /** Reading a Skill must never create files, repair a missing link, or replace
   * the directory that used to be at the managed path. */
  #existingDirectory(skill: LibrarySkill) {
    const managed = this.skillDirPath(skill.name);
    const dir = skill.linkedDir ? resolve(skill.linkedDir) : managed;
    try {
      if (!skill.linkedDir && lstatSync(managed).isSymbolicLink()) return null;
      const root = realpathSync(dir);
      const main = lstatSync(join(root, "SKILL.md"));
      return main.isFile() ? root : null;
    } catch {
      return null;
    }
  }

  #requireExistingDirectory(skill: LibrarySkill) {
    const root = this.#existingDirectory(skill);
    if (!root) throw new Error("Skill directory or SKILL.md is unavailable");
    return root;
  }

  listFiles(entry: LibraryEntry & { resource: LibrarySkill }): SkillFileList {
    const dirPath = this.skillDirPath(entry.resource.name);
    const root = this.#existingDirectory(entry.resource);
    const files = root ? walkSkillDirFiles(root) : [];
    const hasCode = files.some((f) => f.path === "code.js");
    return {
      entryId: entry.id,
      name: entry.resource.name,
      dirPath,
      linkedDir: entry.resource.linkedDir ?? null,
      hasCode,
      files,
    };
  }

  readFile(entry: LibraryEntry & { resource: LibrarySkill }, relPath: string): SkillFileContent {
    const safeRel = assertSafeSkillRelPath(relPath);
    const dirPath = this.#requireExistingDirectory(entry.resource);
    const full = resolve(dirPath, safeRel);
    const rootReal = realpathSync(dirPath);
    const fullReal = realpathSync(full);
    if (fullReal !== rootReal && !fullReal.startsWith(`${rootReal}${sep}`)) {
      throw new Error("Path escapes skill directory");
    }
    const st = statSync(fullReal);
    if (!st.isFile()) throw new Error("Not a file");
    if (st.size > MAX_EDITABLE_FILE_BYTES) {
      throw new Error(`File exceeds editable size limit (${MAX_EDITABLE_FILE_BYTES} bytes)`);
    }
    const buf = readFileSync(fullReal);
    if (isLikelyBinaryBuffer(buf, fullReal)) {
      throw new Error("Binary file cannot be edited as text");
    }
    const text = buf.toString("utf8");
    return {
      entryId: entry.id,
      name: entry.resource.name,
      path: safeRel,
      text,
      mtimeMs: Math.round(st.mtimeMs),
      size: st.size,
      hash: sha256Hex(buf),
    };
  }

  changeFile(
    entry: LibraryEntry & { resource: LibrarySkill },
    change: SkillFileChange,
    save: (resource: LibrarySkill) => void,
  ): SkillFileResult | null {
    const path = assertSafeSkillRelPath(change.path);
    const full = editablePath(this.#requireExistingDirectory(entry.resource), path);
    const deleting = change.action === "delete";
    if (deleting && path.toLowerCase() === "skill.md") throw new Error("Cannot delete SKILL.md from a skill");
    const next = change.action === "write" ? Buffer.from(change.text) : null;
    if (next && (next.length > MAX_EDITABLE_FILE_BYTES || isLikelyBinaryBuffer(next, full)))
      throw new Error("Only editable text files within the size limit can be saved");
    const before = existsSync(full) ? this.readFile(entry, path) : null;
    const previousHash = before?.hash ?? null;
    const info = { entryId: entry.id, path, previousHash, bytes: next?.length ?? 0 };
    if (change.expectedHash === undefined) {
      if (deleting && !before) throw new Error("Skill file not found");
      return { ...info, result: "preview", hash: previousHash };
    }
    if (change.expectedHash !== previousHash) return null;
    const hash = next ? sha256Hex(next) : null;
    if (hash === previousHash) return { ...info, result: "unchanged", hash };
    // Preserve the exact old bytes if the metadata transaction rejects the edit.
    const original = before ? readFileSync(full) : null;
    if (original && sha256Hex(original) !== previousHash) return null;
    try {
      if (next) atomicWriteFile(full, next, !before);
      else unlinkSync(full);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST" && !before) return null;
      throw error;
    }
    try {
      const updated = extractSkillMetadataFromDir(this.#requireExistingDirectory(entry.resource), entry.resource);
      save({ ...updated, name: entry.resource.name });
    } catch (error) {
      const current = existsSync(full) ? sha256Hex(readFileSync(full)) : null;
      if (current === hash) {
        if (original) atomicWriteFile(full, original, deleting);
        else unlinkSync(full);
      }
      throw error;
    }
    return { ...info, result: deleting ? "deleted" : "written", hash };
  }

  writeFile(
    entry: LibraryEntry & { resource: LibrarySkill },
    relPath: string,
    text: string,
    options: { expectedHash?: string } = {},
  ): { file: SkillFileContent; updatedSkill: LibrarySkill } {
    const safeRel = assertSafeSkillRelPath(relPath);
    const byteLen = Buffer.byteLength(text, "utf8");
    if (byteLen > MAX_EDITABLE_FILE_BYTES) {
      throw new Error(`File exceeds editable size limit (${MAX_EDITABLE_FILE_BYTES} bytes)`);
    }
    const dirPath = this.#requireExistingDirectory(entry.resource);
    const rootReal = realpathSync(dirPath);
    const full = editablePath(rootReal, safeRel);

    if (options.expectedHash) {
      if (!existsSync(full)) throw new Error("File was removed since you opened it");
      const currentHash = sha256Hex(readFileSync(full));
      if (currentHash !== options.expectedHash) {
        throw new Error("File was modified on disk since you opened it; reload before saving");
      }
    }

    atomicWriteFile(full, text);
    const st = statSync(full);
    const updatedSkill = extractSkillMetadataFromDir(rootReal, {
      name: entry.resource.name,
      description: entry.resource.description,
      version: entry.resource.version,
      routerPolicy: entry.resource.routerPolicy,
      linkedDir: entry.resource.linkedDir ?? undefined,
    });
    // Preserve exact entry slug name even if user omitted name: frontmatter
    const preservedSkill: LibrarySkill = {
      ...updatedSkill,
      name: entry.resource.name,
    };

    return {
      file: {
        entryId: entry.id,
        name: entry.resource.name,
        path: safeRel,
        text,
        mtimeMs: Math.round(st.mtimeMs),
        size: st.size,
        hash: sha256Hex(text),
      },
      updatedSkill: preservedSkill,
    };
  }

  deleteFile(entry: LibraryEntry & { resource: LibrarySkill }, relPath: string): { updatedSkill: LibrarySkill } {
    const safeRel = assertSafeSkillRelPath(relPath);
    if (safeRel.toLowerCase() === "skill.md") {
      throw new Error("Cannot delete SKILL.md from a skill");
    }
    const dirPath = this.#requireExistingDirectory(entry.resource);
    const rootReal = realpathSync(dirPath);
    const full = editablePath(rootReal, safeRel);
    if (existsSync(full)) unlinkSync(full);
    const updatedSkill = extractSkillMetadataFromDir(rootReal, {
      name: entry.resource.name,
      description: entry.resource.description,
      version: entry.resource.version,
      routerPolicy: entry.resource.routerPolicy,
      linkedDir: entry.resource.linkedDir ?? undefined,
    });
    return {
      updatedSkill: { ...updatedSkill, name: entry.resource.name },
    };
  }
}
