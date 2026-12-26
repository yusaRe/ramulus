# @ramulus/profile

[简体中文](README.zh-CN.md)

The `accountAdditions` snapshot freezes additional Library resources for each targeted launch profile. The Host selects the active account after resolving authentication, then strips the private map before starting the adapter. Existing snapshots without this field remain valid.

Self-contained Skill, Profile (role package), Suite (orchestration mode package), and offline L3 Help Topic loader, registry, validator, and L0–L3 adoption resolver backed by the unified root [`builtins/`](../../builtins/README.md) catalog.

## Package model

- **Skill (`SKILL.md` + `references/*.md`):** Single reusable capability or workflow with YAML frontmatter, deterministic `sha256` content digest, `domain` metadata, and L2 reference files.
- **Profile (`PROFILE.md` + `references/` + bundled `skills/` + optional `mcp.json`):** Self-contained single Agent role specifying `access` (`workspace` | `read-only`), `nativeSubagentEligible`, and Capability Routing metadata:
  - `archetype?: RoleArchetype` (`planner | scout | builder | critic | chronicler`)
  - `executor?: ExecutorId | null` (and optional `model`, `effort`; built-in Profiles leave these omitted/`null`)
  - `preferHeterogeneousFrom?: PackageSlug[]` (up to 8 upstream profile slugs to avoid running on the same executor)
  - `requiredHostTags?: string[]` (up to 8 host capability/platform tags such as `"computer:ready"` or `"peer:ready"`)
  - `category?: SuiteCategory`, `whenToUse?: string`, `starters?: SuiteStarter[]`
- **Suite (`SUITE.md` + `orchestration.yaml` + optional `profiles/` + shared `skills/` + `references/` + read-only `templates/`):** Generalized collaboration paradigm defining delegation topology, `worktreePolicy`, acceptance gates, reference-first composition metadata (`requiresProfiles`, `requiresSkills`), and discovery metadata:
  - `category: SuiteCategory` (`delivery | quality | knowledge | multi-host`, default `"delivery"`)
  - `whenToUse?: string` (concise usage guidance shown in `SuitePopover` and `SuiteGallery`)
  - `starters?: SuiteStarter[]` (up to 4 `{ label, prompt }` draft starters)
  - `requiresProfiles?: PackageSlug[]` & `requiresSkills?: PackageSlug[]` (explicit portable dependencies; `exportSuitePackage` supports optional `{ bundleProfiles, bundleSkills }` / `--bundle` for zero-dependency offline sharing)
- **Help Topics (`topics/*.md`):** Curated offline L3 guides powering `ramulus help <topic>`.

The `@ramulus/profile/topics` entry loads the help catalog independently of the Skill, Profile and Suite loaders.

## Frontmatter round-trip, validation & `unknown_profile_ref` warnings

Importers call `loadValidatedPackageDirectory()` and use only its validated `pkg`. It shares the single directory read and parse path with `validatePackageDirectory()`. A package may omit `manifest.json`. When present it must be a JSON object, and any declared digest must match the contents. Validation errors return the issues and a null package.

Validation warns above 2,400 estimated tokens for a Skill body and 4,000 for each reference file. The Agent reads these on demand. Active Profile and Suite bodies enter the session instructions directly and retain a 900-token recommendation each. These counts exclude YAML frontmatter on entry files. Warnings preserve the full text. Built-in packages must pass validation without warnings.

- **Deterministic YAML subset (`src/frontmatter.ts`):** `parseFrontmatter`, `parseYaml`, and `renderFrontmatter` parse and serialize scalars, arrays, and nested object arrays (such as `starters: [{ label, prompt }]`) without external YAML dependencies.
- **Canonical digest round-trip (`src/loader.ts`):** `canonicalProfileFiles` writes `archetype`, `executor`, `model`, `effort`, `preferHeterogeneousFrom`, `requiredHostTags`, `category` (when non-default), `whenToUse`, and `starters` when defined/non-empty, and `canonicalSuiteFiles` writes `category`, `whenToUse`, `starters`, `requiresProfiles`, and `requiresSkills`, so `exportProfilePackage` / `exportSuitePackage` → `validatePackageDirectory` → `loadProfileDirectory` / `loadSuiteDirectory` round-trips with identical `sha256` `digest`.
- **Library conversion (`src/resolver.ts`):** `libraryProfileToPackage` and `librarySuiteToPackage` preserve all Profile routing fields (`archetype`, `executor`, `model`, `effort`, `preferHeterogeneousFrom`, `requiredHostTags`) and Suite metadata (`category ?? "delivery"`, `whenToUse`, `starters`, `requiresProfiles`, `requiresSkills`).
- **Dynamic Profile reference validation (`loadSuiteFromMap` vs. built-in strictness):**
  - Known standalone built-in Profiles are discovered dynamically from `builtins/profiles/` (`discoverBuiltinStandaloneProfileNames()`, or passed via `options.knownProfileNames`).
  - `entryProfile` resolves against `suite.profiles`, `knownProfileNames`, or `requiresProfiles`. An undeclared, unbundled `entryProfile` emits an **`error`** (`missing_entry_profile`); an external `entryProfile` declared in `requiresProfiles` emits an informative **`warning`** (`external_profile_ref`) so shared community Suites validate cleanly offline.
  - Built-in package tests (`src/profile.test.ts`) enforce **zero errors and zero warnings** across all 5 standalone built-in Profiles and 7 paradigm Suites and verify every referenced profile resolves across `suite.profiles` + `ProfileCatalog`, with zero hardcoded `executor`/`model`/`effort`.

## Unified built-in catalog (`builtins/`)

`resolveBuiltinsDir()` locates the unified catalog via `RAMULUS_BUILTINS_DIR` override → packaged app sibling/parent (`Contents/Resources/builtins`) → repository root `builtins/`:

- **18 built-in Skills** under `builtins/skills/`: 15 general built-in Skills (`ramulus-browser`, `ramulus-computer`, `ramulus-computer-live` when available, `ramulus-video-studio`, `ramulus-core`, `ramulus-genui`, `ramulus-help`, `ramulus-history`, `ramulus-library`, `ramulus-settings`, `ramulus-orchestration`, `ramulus-plans`, `ramulus-spec`, `ramulus-workspace-ops`, `ramulus-worktree`) plus 3 role-disjoint Companion Skills (`ramulus-companion-main`, `ramulus-companion-worker`, `ramulus-companion-delegate`).
- **5 standalone built-in Profiles** under `builtins/profiles/` mapped 1:1 across all 5 `RoleArchetype`s and both everyday knowledge work and software engineering: `coordinator`, `researcher`, `builder`, `reviewer`, `writer`.
- **7 generalized paradigm built-in Suites** under `builtins/suites/` (reference-first composition of 3–4 roles from the 5 standalone Profiles, zero suite-local profile clones):
  - `delivery`: `goal-driven` (`hub-spoke`), `spec-driven` (`pipeline-dag`, `requiresSkills: [ramulus-spec]`), `parallel-fanout` (`worktree-fanout`), `pipeline` (`pipeline-dag`)
  - `knowledge`: `council` (`council`)
  - `quality`: `bakeoff` (`worktree-fanout`)
  - `multi-host`: `cross-host` (`cross-host-hybrid`)
- **9 L3 Help Topics** under `builtins/topics/`: `work-model`, `agent-grants`, `worktrees`, `orchestration`, `multi-host`, `recovery`, `exit-codes`, `skills`, `spec`.

## Guidance-first adoption, L0 team summary & `ramulus-env`

`resolveAgentAdoption()` builds L0 guidance from `GuidanceScenario` and in-memory `RamulusEnvContext` facts. `buildL0Bootstrap()` budgets 350 estimated tokens or 700 for Companion Main. Native discovery lists each enabled general Skill. The model can load its full guide and references directly and use `ramulus-env` as a fallback index. Each short description adds context. Same-name user Library Skills take precedence and the optional `ramulus-skills` router stays independent.

When a session has general built-ins, the Workbench Agent and its orchestration workers get a shared lookup path. Native Suite roles also carry this guidance in their runtime instructions. Before using a Ramulus command, read the matching guide at `"$RAMULUS_SKILLS_DIR/ramulus-env/.skills/<name>/SKILL.md"` or use the native loader. If the name is unclear or the read fails, consult `"$RAMULUS_SKILLS_DIR/ramulus-env/SKILL.md"`. The path works even when an adapter exposes individual files instead of a top-level directory for each Skill.

Default and orchestration sessions prioritize short task hints by role archetype and workspace state. For example, researchers can trace decisions with `ramulus-history` and reviewers can compare worktrees with `ramulus-worktree`. Hints reference only adopted built-ins and leave Skill selection, portable role packages and permissions unchanged. Target, read-only and approval instructions take priority when space is tight.

`BuiltinSkillsPolicy` selects the global and session defaults. Dedicated surfaces retain their required domain Skill and Live also requires `ComputerSettings.live.enabled`. Companion stages only the active role’s private guide. Only an active `ramulus-genui` prompts the model to include one visual for charts, flows, multi-option comparisons or UI evidence. Simple replies stay brief. In writable Git workspaces, `worktree create` isolates parallel edits and `worktree transfer` moves a conversation. Read-only sessions get inspection guidance.

Honor the requested browser, profile, window or tab. “Use Chrome” means the user’s actual Chrome window. Preserve the original context for signed-in tabs and unsaved forms. Otherwise try the built-in browser first (`--backend desktop_bridge` for a new session), then the user’s existing browser profile, and finally `--backend headless_cdp` when a clean session fits. `auto` can skip straight to headless and `--profile` selects a Ramulus profile. Explain unavailable targets and never silently substitute another. Hand off login and challenges in the original session.

When a Suite is active, `ResolveAdoptionInput.resolvedRosterSummary` (`{ role, archetype?, executor }[]`) lets `buildL0Bootstrap()` append:

- A compact team summary (`Team (<suite>): role[archetype]=executor, ...`), and
- The delegation directive instructing the Agent to pass `--profile <role>` and omit `--executor`/`--model`/`--effort` when calling `"$RAMULUS_CLI_BIN" assignment apply` or `agent delegate` so Host Capability Routing and user defaults govern child dispatch.
- For Suites declaring `requiresSkills: [ramulus-spec]` (such as `spec-driven`), L0 orchestration guidance also highlights `ramulus-spec`, the Planning Boundary before human approval, and `ramulus spec task check`.

Companion Main aims to reply within 3–5 seconds. Main handles routine lookups, small comparisons across files, calculations and follow-ups directly and can continue after a progress update. When duration is unclear, Main checks the scope first. Only confirmed long-running work such as sustained waits or large batches warrants a background Worker. Main checks the accepted Worker ID before confirming, then verifies and publishes findings from private reports. Workers aim to report early evidence within 30 seconds. Main aims to deliver a verified finding or blocker within the first minute. Timing depends on the executor and available capacity.

Deterministic trimming (`withoutCustom` → `withConciseDelegation` → `withoutRoster` → `withoutEnv` → minimal) keeps the header within its scenario budget even for large rosters. Companion-turn-internal `ramulus-companion-{main,worker,delegate}` Skills are excluded from non-Companion sessions and kept strictly disjoint by `companionRole`. User Workspace Library, Profile, and Suite skills merge ahead of built-ins with override precedence; `summary` reports `guidanceScenario` and `systemRouter`.

- Entry: `src/index.ts` (and `@ramulus/profile/topics` → `src/topics.ts`)
- Workspace dependencies: `@ramulus/core`

[Built-ins catalog](../../builtins/README.md) · [Skill + CLI architecture](../../docs/en/architecture/skill-cli-system.md) · [Source organization](../../docs/en/architecture/source-organization.md) · [Layering](../../docs/en/architecture/layering.md)
