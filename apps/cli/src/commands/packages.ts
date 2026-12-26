// Self-contained Skill, Profile, and Suite inspection, validation, export, and import commands.
import { resolve } from "node:path";
import { ExecutorId, type ProfilePackage, type SkillPackage, type SuitePackage } from "@ramulus/core";
import {
  defaultProfileCatalog,
  exportProfilePackage,
  exportSkillPackage,
  exportSuitePackage,
  loadValidatedPackageDirectory,
  validatePackageDirectory,
} from "@ramulus/profile";
import { flagBool, flagStr } from "../framework/args.ts";
import { isAgentMode, requireHostMethod, resolveSingleTarget } from "../framework/client.ts";
import { assertReceiptAccepted, CliError, EXIT_AUTH, EXIT_NOT_FOUND, EXIT_USAGE } from "../framework/envelope.ts";
import { listing, preview } from "../framework/output.ts";
import type { CommandRegistry } from "../framework/registry.ts";
import { cliText as t } from "../i18n.ts";

function rethrowAuthError(err: unknown): void {
  if (err instanceof CliError && err.exitCode === EXIT_AUTH && err.code !== "host_token_missing") throw err;
}

function toLibraryProfileResource(p: ProfilePackage) {
  return {
    kind: "profile" as const,
    name: p.name,
    description: p.description,
    ...(p.category ? { category: p.category } : {}),
    ...(p.whenToUse ? { whenToUse: p.whenToUse } : {}),
    ...(p.starters?.length ? { starters: p.starters } : {}),
    text: p.entryMarkdown,
    references: p.references,
    bundledSkills: p.bundledSkills.map((s) => ({
      kind: "skill" as const,
      name: s.name,
      description: s.description,
      text: s.entryMarkdown,
      references: s.references,
      version: s.version,
      digest: s.digest,
      source: "bundled" as const,
    })),
    bundledMcp: p.bundledMcp,
    optionalLibrarySkills: p.optionalLibrarySkills,
    optionalLibraryMcp: p.optionalLibraryMcp,
    access: p.access,
    ...(p.archetype !== undefined ? { archetype: p.archetype } : {}),
    ...(p.executor !== undefined ? { executor: p.executor } : {}),
    ...(p.model !== undefined ? { model: p.model } : {}),
    ...(p.effort !== undefined ? { effort: p.effort } : {}),
    ...(p.preferHeterogeneousFrom?.length ? { preferHeterogeneousFrom: p.preferHeterogeneousFrom } : {}),
    ...(p.requiredHostTags?.length ? { requiredHostTags: p.requiredHostTags } : {}),
    nativeSubagentEligible: p.nativeSubagentEligible,
    version: p.version,
    digest: p.digest,
  };
}

function suiteAllRoleNames(suite: SuitePackage): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const add = (slug: string | undefined) => {
    if (!slug || seen.has(slug)) return;
    seen.add(slug);
    out.push(slug);
  };
  add(suite.orchestration.entryProfile);
  for (const p of suite.profiles) add(p.name);
  for (const slug of suite.requiresProfiles ?? []) add(slug);
  for (const rule of suite.orchestration.delegationRules) {
    add(rule.fromProfile);
    for (const target of rule.toProfiles) add(target);
  }
  return out;
}

export function registerPackageCommands(registry: CommandRegistry): void {
  // ── skills ──
  registry.register({
    family: "skills",
    subcommand: "list",
    view: "list",
    summary: "List available built-in and granted Skills",
    handler: async ({ parsed, env }) => {
      try {
        const target = await resolveSingleTarget(parsed, env);
        try {
          const skills = await requireHostMethod(target.client, "listSkills")();
          return {
            ...listing(skills, parsed, env, target.label, (s) => ({
              id: s.name,
              status: s.domain,
              title: preview(s.description),
            })),
            renderText: (data) =>
              (data as typeof skills).map((s) => `${s.name.padEnd(26)} [${s.domain}] ${s.description}`).join("\n"),
          };
        } finally {
          target.close();
        }
      } catch (err) {
        rethrowAuthError(err);
        const skills = defaultProfileCatalog.listSkills();
        return {
          ...listing(skills, parsed, env, "builtins", (s) => ({
            id: s.name,
            status: s.domain,
            title: preview(s.description),
          })),
          renderText: (data) =>
            (data as typeof skills).map((s) => `${s.name.padEnd(26)} [${s.domain}] ${s.description}`).join("\n"),
        };
      }
    },
  });

  registry.register({
    family: "skills",
    subcommand: "get",
    view: "summary",
    examples: [
      "ramulus skills get ramulus-orchestration",
      "ramulus skills get ramulus-core --ref recovery-and-receipts.md",
    ],
    summary: "Read a Skill's SKILL.md or a specific L2 reference file",
    usage: "ramulus skills get <name> [--ref <file.md>] [--json]",
    flags: [{ name: "ref", type: "string", description: "Read a specific references/<file.md> document" }],
    handler: async ({ parsed, args, env }) => {
      const name = args[0];
      if (!name)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus skills get <name>",
        });
      const refName = flagStr(parsed, "ref");
      let skill = null;
      try {
        const target = await resolveSingleTarget(parsed, env);
        try {
          if (target.client.getSkill) skill = await target.client.getSkill(name);
        } finally {
          target.close();
        }
      } catch (err) {
        rethrowAuthError(err);
        skill = null;
      }
      skill ??= defaultProfileCatalog.getSkill(name);
      if (!skill)
        throw new CliError({ exitCode: EXIT_NOT_FOUND, code: "not_found", message: `Skill "${name}" not found` });
      if (refName) {
        const refBody = skill.references[refName];
        if (refBody === undefined) {
          throw new CliError({
            exitCode: EXIT_NOT_FOUND,
            code: "reference_not_found",
            message: `Reference "${refName}" not found in skill "${name}". Available: ${Object.keys(skill.references).join(", ")}`,
          });
        }
        return { data: { name: skill.name, ref: refName, content: refBody }, renderText: () => refBody };
      }
      return {
        data: skill,
        summary: () => ({
          data: { name: skill.name, entryMarkdown: skill.entryMarkdown, references: Object.keys(skill.references) },
        }),
        renderText: () =>
          flagBool(parsed, "full")
            ? [
                skill.entryMarkdown,
                ...Object.entries(skill.references).map(([name, body]) => `## ${name}\n\n${body}`),
              ].join("\n\n")
            : skill.entryMarkdown,
      };
    },
  });

  registry.register({
    family: "skills",
    subcommand: "validate",
    summary: "Validate a portable Skill directory against schema, security, and token-budget rules",
    usage: "ramulus skills validate <dir> [--json]",
    handler: async ({ args }) => {
      const dir = args[0];
      if (!dir)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus skills validate <dir>",
        });
      const result = validatePackageDirectory(resolve(dir));
      if (!result.ok || result.kind !== "skill") {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_skill_package",
          message:
            result.issues.map((i) => `${i.code}: ${i.message}`).join("; ") || "Directory is not a valid Skill package",
        });
      }
      return {
        data: result,
        renderText: () =>
          `✓ skill ${result.name}@${result.version} (${result.digest}) · ${result.stats.fileCount} files · L1=${result.stats.entryTokens}t`,
      };
    },
  });

  registry.register({
    family: "skills",
    subcommand: "export",
    summary: "Export a Skill as a portable self-contained directory",
    usage: "ramulus skills export <name> --out <dir> [--json]",
    flags: [{ name: "out", type: "string", required: true, description: "Output directory path" }],
    handler: async ({ parsed, args, env }) => {
      const name = args[0];
      const out = flagStr(parsed, "out");
      if (!name || !out)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus skills export <name> --out <dir>",
        });
      let skill = null;
      try {
        const target = await resolveSingleTarget(parsed, env);
        try {
          if (target.client.getSkill) skill = await target.client.getSkill(name);
        } finally {
          target.close();
        }
      } catch (err) {
        rethrowAuthError(err);
        skill = null;
      }
      skill ??= defaultProfileCatalog.getSkill(name);
      if (!skill)
        throw new CliError({ exitCode: EXIT_NOT_FOUND, code: "not_found", message: `Skill "${name}" not found` });
      const res = exportSkillPackage(skill, resolve(out));
      return { data: res, renderText: () => `Exported skill ${name} to ${res.path} (${res.digest})` };
    },
  });

  registry.register({
    family: "skills",
    subcommand: "import",
    flags: [
      { name: "workspace", type: "string", description: "Legacy compatibility option (import uses the Host Library)" },
    ],
    summary: "Validate and import a portable Skill directory into the Host Library",
    usage: "ramulus skills import <dir> [--json]",
    mutating: true,
    requiredCapabilities: ["library.manage"],
    handler: async ({ parsed, args, env }) => {
      const dir = args[0];
      if (!dir)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus skills import <dir>",
        });
      const {
        pkg,
        validation: { issues },
      } = loadValidatedPackageDirectory(resolve(dir));
      if (pkg?.kind !== "skill") {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_skill_package",
          message:
            issues.map((i) => `${i.code}: ${i.message}`).join("; ") ||
            t("Expected a Skill directory", "请指定技能目录"),
        });
      }
      const target = await resolveSingleTarget(parsed, env);
      try {
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "library.add",
            {
              resource: {
                kind: "skill",
                name: pkg.name,
                description: pkg.description,
                text: pkg.entryMarkdown,
                references: pkg.references,
                version: pkg.version,
                digest: pkg.digest,
                source: "library",
              },
            },
            flagStr(parsed, "command-id"),
          ),
          "skills import",
        );
        return { data: { name: pkg.name, digest: pkg.digest, entryId: receipt.result?.entryId ?? null }, receipt };
      } finally {
        target.close();
      }
    },
  });

  // ── profile ──
  registry.register({
    family: "profile",
    subcommand: "list",
    view: "list",
    summary: "List available Role Profile packages (Library + built-in)",
    handler: async ({ parsed, env }) => {
      let scope = "builtins";
      const byName = new Map(defaultProfileCatalog.listProfiles().map((p) => [p.name, p]));
      try {
        const target = await resolveSingleTarget(parsed, env);
        try {
          if (target.client.listProfiles) {
            scope = target.label;
            for (const p of await target.client.listProfiles()) byName.set(p.name, p);
          }
        } finally {
          target.close();
        }
      } catch (err) {
        rethrowAuthError(err);
        // offline fallback to builtin catalog
      }
      const profiles = [...byName.values()];
      return {
        ...listing(profiles, parsed, env, scope, (s) => ({
          id: s.name,
          status: s.access,
          source: s.source,
          archetype: s.archetype,
          title: preview(s.description),
        })),
        renderText: (data) =>
          (data as typeof profiles)
            .map(
              (p) =>
                `${p.name.padEnd(20)} [${p.source}${p.access === "read-only" ? "/read-only" : ""}${p.archetype ? `/${p.archetype}` : ""}] ${p.description}`,
            )
            .join("\n"),
      };
    },
  });

  registry.register({
    family: "profile",
    subcommand: "show",
    flags: [{ name: "suite", type: "string", description: "Suite name" }],
    summary: "Inspect a Role Profile package (instructions, access mode, bundled skills & MCP)",
    usage: "ramulus profile show <name> [--suite <suiteName>] [--json]",
    handler: async ({ parsed, args, env }) => {
      const name = args[0];
      if (!name)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus profile show <name>",
        });
      const suiteName = flagStr(parsed, "suite") ?? null;
      let prof = null;
      try {
        const target = await resolveSingleTarget(parsed, env);
        try {
          if (target.client.getProfile) prof = await target.client.getProfile(name, suiteName);
        } finally {
          target.close();
        }
      } catch (err) {
        rethrowAuthError(err);
        prof = null;
      }
      prof ??= defaultProfileCatalog.getProfile(name, suiteName);
      if (!prof)
        throw new CliError({ exitCode: EXIT_NOT_FOUND, code: "not_found", message: `Profile "${name}" not found` });
      return {
        data: prof,
        renderText: () =>
          [
            `# ${prof.name}@${prof.version} (${prof.source}${prof.access === "read-only" ? "/read-only" : ""})`,
            prof.description,
            ...(prof.archetype ? [`Archetype: ${prof.archetype}`] : []),
            ...(prof.executor ? [`Executor: ${prof.executor}`] : []),
            ...(prof.preferHeterogeneousFrom?.length
              ? [`Prefer heterogeneous from: ${prof.preferHeterogeneousFrom.join(", ")}`]
              : []),
            ...(prof.requiredHostTags?.length ? [`Required host tags: ${prof.requiredHostTags.join(", ")}`] : []),
            `Bundled skills: ${prof.bundledSkills.map((s) => s.name).join(", ") || "none"}`,
            "",
            prof.entryMarkdown,
          ].join("\n"),
      };
    },
  });

  registry.register({
    family: "profile",
    subcommand: "validate",
    summary: "Validate a portable self-contained Role Profile directory",
    usage: "ramulus profile validate <dir> [--json]",
    handler: async ({ args }) => {
      const dir = args[0];
      if (!dir)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus profile validate <dir>",
        });
      const result = validatePackageDirectory(resolve(dir));
      if (!result.ok || result.kind !== "profile") {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_profile_package",
          message:
            result.issues.map((i) => `${i.code}: ${i.message}`).join("; ") ||
            "Directory is not a valid Profile package",
        });
      }
      return { data: result, renderText: () => `✓ profile ${result.name}@${result.version} (${result.digest})` };
    },
  });

  registry.register({
    family: "profile",
    subcommand: "export",
    flags: [
      { name: "out", type: "string", description: "Output file" },
      { name: "suite", type: "string", description: "Suite name" },
    ],
    summary: "Export a Role Profile as a self-contained portable directory",
    usage: "ramulus profile export <name> --out <dir> [--suite <suiteName>]",
    handler: async ({ parsed, args, env }) => {
      const name = args[0];
      const out = flagStr(parsed, "out");
      if (!name || !out)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus profile export <name> --out <dir>",
        });
      const suiteName = flagStr(parsed, "suite") ?? null;
      let prof = null;
      try {
        const target = await resolveSingleTarget(parsed, env);
        try {
          if (target.client.getProfile) prof = await target.client.getProfile(name, suiteName);
        } finally {
          target.close();
        }
      } catch (err) {
        rethrowAuthError(err);
        prof = null;
      }
      prof ??= defaultProfileCatalog.getProfile(name, suiteName);
      if (!prof)
        throw new CliError({ exitCode: EXIT_NOT_FOUND, code: "not_found", message: `Profile "${name}" not found` });
      const res = exportProfilePackage(prof, resolve(out));
      return { data: res, renderText: () => `Exported profile ${name} to ${res.path} (${res.digest})` };
    },
  });

  registry.register({
    family: "profile",
    subcommand: "import",
    summary: "Validate and import a self-contained Role Profile directory into the Host Library",
    usage: "ramulus profile import <dir> [--json]",
    mutating: true,
    requiredCapabilities: ["library.manage"],
    handler: async ({ parsed, args, env }) => {
      const dir = args[0];
      if (!dir)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus profile import <dir>",
        });
      const {
        pkg,
        validation: { issues },
      } = loadValidatedPackageDirectory(resolve(dir));
      if (pkg?.kind !== "profile") {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_profile_package",
          message:
            issues.map((i) => `${i.code}: ${i.message}`).join("; ") ||
            t("Expected a Profile directory", "请指定角色目录"),
        });
      }
      const target = await resolveSingleTarget(parsed, env);
      try {
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "library.add",
            {
              resource: toLibraryProfileResource(pkg),
            },
            flagStr(parsed, "command-id"),
          ),
          "profile import",
        );
        return { data: { name: pkg.name, digest: pkg.digest, entryId: receipt.result?.entryId ?? null }, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "profile",
    subcommand: "install",
    summary: "Install Role Profile package(s) from a GitHub repo (owner/repo), Git URL, or local directory",
    usage: "ramulus profile install <source> [--replace] [--json]",
    operatorOnly: true,
    mutating: true,
    flags: [{ name: "replace", type: "boolean", description: "Replace existing Library Profiles with the same name" }],
    handler: async ({ parsed, args, env }) => {
      if (isAgentMode(env)) {
        throw new CliError({
          exitCode: EXIT_AUTH,
          code: "operator_required",
          message: "Installing Role Profiles from external sources requires local operator mode.",
        });
      }
      const source = args[0];
      if (!source)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus profile install <source> [--replace]",
        });
      const replaceExisting = flagBool(parsed, "replace");
      const target = await resolveSingleTarget(parsed, env);
      try {
        if (!target.client.libraryPackagesInstall) {
          throw new CliError({
            exitCode: EXIT_NOT_FOUND,
            code: "pkg_install_unavailable",
            message: "Package source installation is not supported by this Host",
          });
        }
        const res = await target.client.libraryPackagesInstall({
          source,
          kinds: ["profile"],
          replaceExisting,
        });
        return {
          data: res,
          renderText: () => {
            const lines = res.installed.map(
              (item) => `${item.updated ? "Updated" : "Installed"} ${item.kind} ${item.name} (${item.entryId})`,
            );
            for (const s of res.skipped) lines.push(`Skipped ${s.kind} ${s.name}: ${s.reason}`);
            return lines.join("\n") || "No matching Profile packages found";
          },
        };
      } finally {
        target.close();
      }
    },
  });

  // ── suite ──
  registry.register({
    family: "suite",
    subcommand: "list",
    view: "list",
    summary: "List available self-contained Orchestration Mode Suites (Library + built-in)",
    handler: async ({ parsed, env }) => {
      let scope = "builtins";
      const byName = new Map(defaultProfileCatalog.listSuites().map((s) => [s.name, s]));
      try {
        const target = await resolveSingleTarget(parsed, env);
        try {
          if (target.client.listSuites) {
            scope = target.label;
            for (const s of await target.client.listSuites()) byName.set(s.name, s);
          }
        } finally {
          target.close();
        }
      } catch (err) {
        rethrowAuthError(err);
        // offline fallback to builtin catalog
      }
      const suites = [...byName.values()];
      return {
        ...listing(suites, parsed, env, scope, (s) => ({
          id: s.name,
          status: s.orchestration.mode,
          source: s.source,
          title: preview(s.description),
          entry: s.orchestration.entryProfile,
        })),
        renderText: (data) =>
          (data as typeof suites)
            .map(
              (s) =>
                `${s.name.padEnd(22)} [${s.source}/${s.category}/${s.orchestration.mode}] entry=${s.orchestration.entryProfile} roles=${suiteAllRoleNames(s).join(",")}`,
            )
            .join("\n"),
      };
    },
  });

  registry.register({
    family: "suite",
    subcommand: "show",
    summary: "Inspect a Suite's orchestration.yaml topology, bundled roles, and read-only templates",
    usage: "ramulus suite show <name> [--json]",
    handler: async ({ parsed, args, env }) => {
      const name = args[0];
      if (!name)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus suite show <name>",
        });
      let suite = null;
      try {
        const target = await resolveSingleTarget(parsed, env);
        try {
          if (target.client.getSuite) suite = await target.client.getSuite(name);
        } finally {
          target.close();
        }
      } catch (err) {
        rethrowAuthError(err);
        suite = null;
      }
      suite ??= defaultProfileCatalog.getSuite(name);
      if (!suite)
        throw new CliError({ exitCode: EXIT_NOT_FOUND, code: "not_found", message: `Suite "${name}" not found` });
      return {
        data: suite,
        renderText: () =>
          [
            `# ${suite.name}@${suite.version} (${suite.source}/${suite.category}/${suite.orchestration.mode})`,
            ...(suite.whenToUse ? [`When to use: ${suite.whenToUse}`] : []),
            `Entry profile: ${suite.orchestration.entryProfile}`,
            `Worktree policy: ${suite.orchestration.worktreePolicy}`,
            `Roles: ${suiteAllRoleNames(suite)
              .map((slug) => {
                const bundled = suite.profiles.find((p) => p.name === slug);
                const resolved = bundled ?? defaultProfileCatalog.getProfile(slug, suite.name);
                return resolved
                  ? `${slug}(${resolved.access === "read-only" ? "read-only" : "workspace"}${resolved.archetype ? `/${resolved.archetype}` : ""}${bundled ? "" : ",ref"})`
                  : `${slug}(ref)`;
              })
              .join(", ")}`,
            ...(suite.requiresProfiles?.length ? [`Requires profiles: ${suite.requiresProfiles.join(", ")}`] : []),
            ...(suite.requiresSkills?.length ? [`Requires skills: ${suite.requiresSkills.join(", ")}`] : []),
            ...(suite.starters?.length ? [`Starters: ${suite.starters.map((st) => st.label).join(", ")}`] : []),
            `Templates: ${Object.keys(suite.templates).join(", ") || "none"}`,
            "",
            suite.entryMarkdown,
          ].join("\n"),
      };
    },
  });

  registry.register({
    family: "suite",
    subcommand: "preview",
    summary: "Preview resolved Executors, Models, Effort, and routing sources for a Suite's roles",
    usage: "ramulus suite preview <name> [--workspace <wsId>] [--parent-executor <exec>] [--json]",
    flags: [
      { name: "workspace", type: "string", description: "Workspace ID for routing and preference resolution" },
      {
        name: "parent-executor",
        type: "string",
        description: "Parent Executor ID for inheritance and heterogeneous review simulation",
      },
    ],
    handler: async ({ parsed, args, env }) => {
      const name = args[0];
      if (!name) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus suite preview <name> [--workspace <wsId>] [--parent-executor <exec>]",
        });
      }
      const workspaceId = flagStr(parsed, "workspace") ?? env.RAMULUS_WORKSPACE_ID;
      const rawParentExec = flagStr(parsed, "parent-executor");
      let parentExecutor: ExecutorId | undefined;
      if (rawParentExec !== undefined) {
        const parsedExec = ExecutorId.safeParse(rawParentExec);
        if (!parsedExec.success) {
          throw new CliError({
            exitCode: EXIT_USAGE,
            code: "invalid_executor",
            message: `Invalid --parent-executor "${rawParentExec}"`,
          });
        }
        parentExecutor = parsedExec.data;
      }
      const target = await resolveSingleTarget(parsed, env);
      try {
        if (!target.client.previewSuite) {
          throw new CliError({
            exitCode: EXIT_NOT_FOUND,
            code: "suite_preview_unavailable",
            message: "Suite preview is not supported by this Host",
          });
        }
        const preview = await target.client.previewSuite(name, {
          ...(workspaceId ? { workspaceId } : {}),
          ...(parentExecutor ? { parentExecutor } : {}),
        });
        return {
          data: preview,
          renderText: () =>
            [
              `Suite ${preview.suite} [${preview.category}/${preview.mode}] · entry=${preview.entryProfile} · readyExecutors=${preview.readyExecutorCount}`,
              ...preview.roles.map((r) => {
                const arch = r.archetype ?? "—";
                const exec = r.resolvedExecutor ?? "unresolved";
                const modelPart = r.resolvedModel ? ` model=${r.resolvedModel}` : "";
                const effortPart = r.resolvedEffort ? ` effort=${r.resolvedEffort}` : "";
                const heteroPart = r.heterogeneousWith ? ` heteroWith=${r.heterogeneousWith}` : "";
                const degradedPart = r.degradedReason ? ` degraded=${r.degradedReason}` : "";
                const entryTag = r.isEntry ? "*" : " ";
                const readyTag = r.ready ? "ready" : "not-ready";
                return `${entryTag} ${r.role.padEnd(20)} [${arch.padEnd(10)}] -> ${exec}${modelPart}${effortPart}  (${r.routingSource}, ${readyTag})${heteroPart}${degradedPart}`;
              }),
            ].join("\n"),
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "suite",
    subcommand: "validate",
    summary: "Validate a portable self-contained Suite directory",
    usage: "ramulus suite validate <dir> [--json]",
    handler: async ({ args }) => {
      const dir = args[0];
      if (!dir)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus suite validate <dir>",
        });
      const result = validatePackageDirectory(resolve(dir));
      if (!result.ok || result.kind !== "suite") {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_suite_package",
          message:
            result.issues.map((i) => `${i.code}: ${i.message}`).join("; ") || "Directory is not a valid Suite package",
        });
      }
      return { data: result, renderText: () => `✓ suite ${result.name}@${result.version} (${result.digest})` };
    },
  });

  registry.register({
    family: "suite",
    subcommand: "export",
    summary: "Export a Suite as a portable directory (use --bundle to embed referenced Profiles and Skills)",
    usage: "ramulus suite export <name> --out <dir> [--bundle]",
    flags: [
      { name: "out", type: "string", required: true, description: "Output directory path" },
      {
        name: "bundle",
        type: "boolean",
        description: "Embed referenced standalone/Library Profiles and Skills for zero-dependency offline sharing",
      },
    ],
    handler: async ({ parsed, args, env }) => {
      const name = args[0];
      const out = flagStr(parsed, "out");
      if (!name || !out)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus suite export <name> --out <dir> [--bundle]",
        });
      const bundle = flagBool(parsed, "bundle");
      let suite: SuitePackage | null = null;
      const remoteProfiles = new Map<string, ProfilePackage>();
      const remoteSkills = new Map<string, SkillPackage>();
      try {
        const target = await resolveSingleTarget(parsed, env);
        try {
          if (target.client.getSuite) suite = await target.client.getSuite(name);
          if (bundle && suite) {
            if (target.client.listProfiles) {
              for (const p of await target.client.listProfiles()) remoteProfiles.set(p.name, p);
            }
            if (target.client.listSkills) {
              for (const s of await target.client.listSkills()) remoteSkills.set(s.name, s);
            }
          }
        } finally {
          target.close();
        }
      } catch (err) {
        rethrowAuthError(err);
        suite = null;
      }
      suite ??= defaultProfileCatalog.getSuite(name);
      if (!suite)
        throw new CliError({ exitCode: EXIT_NOT_FOUND, code: "not_found", message: `Suite "${name}" not found` });

      const bundleProfiles: ProfilePackage[] = [];
      const bundleSkills: SkillPackage[] = [];
      if (bundle) {
        const bundledProfileNames = new Set(suite.profiles.map((p) => p.name));
        for (const slug of suiteAllRoleNames(suite)) {
          if (bundledProfileNames.has(slug)) continue;
          const prof = remoteProfiles.get(slug) ?? defaultProfileCatalog.getProfile(slug, suite.name);
          if (prof) {
            bundledProfileNames.add(slug);
            bundleProfiles.push(prof);
          }
        }
        const bundledSkillNames = new Set(suite.sharedSkills.map((s) => s.name));
        for (const slug of suite.requiresSkills ?? []) {
          if (bundledSkillNames.has(slug)) continue;
          const sk = remoteSkills.get(slug) ?? defaultProfileCatalog.getSkill(slug);
          if (sk) {
            bundledSkillNames.add(slug);
            bundleSkills.push(sk);
          }
        }
      }

      const res = exportSuitePackage(suite, resolve(out), {
        ...(bundleProfiles.length ? { bundleProfiles } : {}),
        ...(bundleSkills.length ? { bundleSkills } : {}),
      });
      return {
        data: {
          ...res,
          bundledProfiles: bundleProfiles.map((p) => p.name),
          bundledSkills: bundleSkills.map((s) => s.name),
        },
        renderText: () =>
          `Exported suite ${name} to ${res.path} (${res.digest})${bundle ? ` [bundled ${bundleProfiles.length} profiles, ${bundleSkills.length} skills]` : ""}`,
      };
    },
  });

  registry.register({
    family: "suite",
    subcommand: "import",
    summary: "Validate and import a self-contained Suite directory into the Host Library",
    usage: "ramulus suite import <dir> [--json]",
    mutating: true,
    requiredCapabilities: ["library.manage"],
    handler: async ({ parsed, args, env }) => {
      const dir = args[0];
      if (!dir)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus suite import <dir>",
        });
      const {
        pkg,
        validation: { issues },
      } = loadValidatedPackageDirectory(resolve(dir));
      if (pkg?.kind !== "suite") {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_suite_package",
          message:
            issues.map((i) => `${i.code}: ${i.message}`).join("; ") ||
            t("Expected a Suite directory", "请指定套件目录"),
        });
      }
      const target = await resolveSingleTarget(parsed, env);
      try {
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "library.add",
            {
              resource: {
                kind: "suite",
                name: pkg.name,
                description: pkg.description,
                category: pkg.category,
                ...(pkg.whenToUse ? { whenToUse: pkg.whenToUse } : {}),
                ...(pkg.starters?.length ? { starters: pkg.starters } : {}),
                text: pkg.entryMarkdown,
                orchestration: pkg.orchestration,
                profiles: pkg.profiles.map(toLibraryProfileResource),
                ...(pkg.requiresProfiles?.length ? { requiresProfiles: pkg.requiresProfiles } : {}),
                ...(pkg.requiresSkills?.length ? { requiresSkills: pkg.requiresSkills } : {}),
                sharedSkills: pkg.sharedSkills.map((s) => ({
                  kind: "skill" as const,
                  name: s.name,
                  description: s.description,
                  text: s.entryMarkdown,
                  references: s.references,
                  version: s.version,
                  digest: s.digest,
                  source: "bundled" as const,
                })),
                references: pkg.references,
                templates: pkg.templates,
                version: pkg.version,
                digest: pkg.digest,
              },
            },
            flagStr(parsed, "command-id"),
          ),
          "suite import",
        );
        return { data: { name: pkg.name, digest: pkg.digest, entryId: receipt.result?.entryId ?? null }, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "suite",
    subcommand: "install",
    summary:
      "Install Suite package(s) (and sibling referenced Profiles/Skills) from GitHub (owner/repo), Git URL, or local directory",
    usage: "ramulus suite install <source> [--replace] [--json]",
    operatorOnly: true,
    mutating: true,
    flags: [{ name: "replace", type: "boolean", description: "Replace existing Library entries with the same name" }],
    handler: async ({ parsed, args, env }) => {
      if (isAgentMode(env)) {
        throw new CliError({
          exitCode: EXIT_AUTH,
          code: "operator_required",
          message: "Installing Suites from external sources requires local operator mode.",
        });
      }
      const source = args[0];
      if (!source)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus suite install <source> [--replace]",
        });
      const replaceExisting = flagBool(parsed, "replace");
      const target = await resolveSingleTarget(parsed, env);
      try {
        if (!target.client.libraryPackagesInstall) {
          throw new CliError({
            exitCode: EXIT_NOT_FOUND,
            code: "pkg_install_unavailable",
            message: "Package source installation is not supported by this Host",
          });
        }
        const res = await target.client.libraryPackagesInstall({
          source,
          kinds: ["suite"],
          replaceExisting,
        });
        return {
          data: res,
          renderText: () => {
            const lines = res.installed.map(
              (item) => `${item.updated ? "Updated" : "Installed"} ${item.kind} ${item.name} (${item.entryId})`,
            );
            for (const s of res.skipped) lines.push(`Skipped ${s.kind} ${s.name}: ${s.reason}`);
            if (res.missingProfiles.length) {
              lines.push(`Missing external Profiles: ${res.missingProfiles.join(", ")}`);
            }
            if (res.missingSkills.length) {
              lines.push(`Missing external Skills: ${res.missingSkills.join(", ")}`);
            }
            return lines.join("\n") || "No matching Suite packages found";
          },
        };
      } finally {
        target.close();
      }
    },
  });
}
