# Verification

[简体中文](../../zh-CN/engineering/verification.md) · [Documentation](../index.md) · [Nightly builds and updates](nightly-builds.md)

Coding agents use [ramulus-dev](../../../.agents/skills/ramulus-dev/SKILL.md) for local tiered development, [ramulus-acceptance](../../../.agents/skills/ramulus-acceptance/SKILL.md) for product acceptance, and [ramulus-ci](../../../.agents/skills/ramulus-ci/SKILL.md) for commits, pushes, and online CI runs.

## Local focused vs. online formal verification

Keep local feedback small. Run `pnpm verify:local` and inspect `pnpm verify:remote plan`. Open a draft PR early to let Actions check dependencies, run package suites and builds, and collect repeatable acceptance evidence. Before merge, verify the PR gate, review relevant evidence and complete missing scenarios on the appropriate platform.

### Remote checks and local reproduction

| Need | Entry point |
| --- | --- |
| Check uncommitted files | `pnpm verify:local` runs Git whitespace checks and fast Biome on up to 80 eligible files, reporting overflow. Add `--test apps/host/src/config.test.ts` for one selected test. Review staged content separately. |
| Preview impact offline | `pnpm verify:remote plan --json` combines the branch diff against local `origin/main` with tracked and untracked edits. Fetch the base before relying on the preview. It cannot attest to uncommitted bytes. |
| Check a pushed task revision | Use existing PR CI first. Authorized upstream writers can request `pnpm verify:remote run --scope auto` with authenticated GitHub CLI. The command checks identity, never commits or pushes, and returns without waiting for jobs. |
| Fill a gap | Choose `host`, `ui`, `rust`, `desktop`, `mobile`, `platform`, `acceptance` or `visual` instead of `auto`. Use `--scope visual --scenario library` for Library alone, `shell` for Workbench, or `all` for both. Explicit scopes are partial. |
| Inspect an existing run | `pnpm verify:remote status <id> --wait 120` shows jobs, durations and failures. Wait up to 3600 seconds. Exit 2 means pending, 1 means failure or unavailable evidence. Resume by ID. |
| Collect evidence | `pnpm verify:remote collect <id> --media` retrieves the receipt and selected artifacts in a new private temporary directory. Add `--baseline <reviewed-visual-directory>` for a local side-by-side HTML comparison of changed PNGs in the same scenario. Omit `--media` for a smaller successful report. Use `pnpm --silent` for machine-readable output. Treat downloaded files as untrusted data. |

[Development verification](../../../.github/workflows/dev-verify.yml) must be installed on the default branch before dispatch. Use a clean upstream task branch with matching remote tip and current base. Automatic mode prefers matching PR CI. It uses the [impact planner](../../../scripts/ci/plan.mjs) when no PR is open. Explicit scopes request separate runs. Fork contributors use regular PR CI. When offline or missing permission, record pending checks and use targeted reproduction. Never upload private work to obtain CI.

The same branch, head, main tip, scope and scenario can share a development run. New work supersedes the same branch and scope combination only within development verification. A local dispatch marker prevents duplicate submissions from linked worktrees. On an unknown response, check Actions history and retry the same lookup. Clear only that request's marker after confirming no run exists. For failed checks inspect the failed steps and rerun affected jobs on the same SHA when safe. A partial rerun requires a new gate receipt. The collector can reuse earlier H5 artifacts within the run only when GitHub retains the same successful job, revision, runner and execution timestamps. The receipt lists the source artifact names. If the evidence cannot be verified, request a full rerun. Never reuse stale, cancelled or missing evidence.

Receipts identify repository, event, head, tested commit, plan, results, run and attempt. Keep the PR head, actual merge test and main push SHA distinct. Development runs do not qualify a merge or release. Receipts last seven days. Visual and sanitized acceptance reports last three days. Preserve reviewed findings and necessary scrubbed media with the PR. H5 captures pair English Light with Chinese Dark across desktop, tablets and phones. Inspect actual images, including failures. When available, `navigation.mp4` replays sampled menu interaction frames at their original cadence. Check `visual.json` for capture status and cumulative API request counts. Supplement uncovered states, motion, locales, real native interactions and live integrations. A successful screenshot job still needs visual review.

Use `pnpm verify:budget` to inspect active local verification slots. The default is one per user and Git repository across linked worktrees. Verification runners, root build, test and typecheck commands, Rust builds and tests, and selected local tests participate. `pnpm accept:env` and `pnpm accept:mobile boot|build` run outside this coordinator, so acceptance environments can run while a verification slot is occupied. Their isolated roots, TTL cleanup, build serialization, simulator lifecycle and teardown rules remain in effect. Commands outside these wrappers and already running simulators remain independent. The existing Vite build controls below remain in effect.

Configure `RAMULUS_VERIFY_SLOTS` and `RAMULUS_VERIFY_WAIT_MS` (default 30000) consistently across workers. For multiple clones use the same private absolute `RAMULUS_VERIFY_DIR`. Heavy local verification defaults to one Turbo task (`RAMULUS_VERIFY_TURBO`), two Vitest workers (`VITEST_MAX_WORKERS`) and two Cargo build jobs (`CARGO_BUILD_JOBS`). A timeout reports the occupant. Never delete the coordinator to free a live slot. The next admission checks process liveness and the isolated environment state. GitHub jobs run independently.

### PR visual evidence

Use `plan.visualReview` from `pnpm verify:remote plan` to identify likely surfaces. Check the actual diff as well. A draft can start CI while capture is pending. Before requesting review or merging, put the changed state under `## Visual changes` after Summary. Show one or two representative views, matched before/after images for fixes or a short recording for an interaction. If recording fails, explain why and show key frames. Include the platform, viewport, theme and any simulation, crop or sampling in the captions. Keep the complete matrix and temporary Actions links under Verification.

Inspect the collection first. General shell navigation cannot demonstrate an editor conflict or update recovery. Capture missing states in an isolated workspace with disposable data. Inspect the final pixels, metadata and audio for personal information. Keep an unresolved privacy or capture issue visible on the draft.

Use GitHub's editor or run the helper from a trusted checkout. Substitute the PR number, actual capture SHA and file paths. Only `publish` writes to GitHub, and it requires authorization to update that PR.

```sh
pnpm pr:visual prepare --pr "$PR" --capture "$HEAD_SHA" \
  --media "$SHOT" --caption "Draft recovery on H5, 390 × 844, dark, simulated conflict"
pnpm pr:visual publish --pr "$PR" --dir "$DIRECTORY" --reviewed "$REVIEW_DIGEST"
pnpm pr:visual check --pr "$PR"
```

- Repeat `--media` and `--caption` in display order for PNG, JPEG, GIF or MP4 files. For a comparison, also mark the earlier file with `--before "$OLD_SHOT" --baseline "$OLD_SHA"`. Use full commit IDs. `--capture` attests to the local capture revision and must match the current PR head.
- For PR CI media, supply `--collection "$DIRECTORY_FROM_COLLECT"` and select the exact files in its visual artifact. Omit `--capture` when all current files come from that collection. A development run remains supplemental.
- `prepare` returns `directory`, `reviewDigest` and `gaps`. A CI-only selection with uncovered surfaces needs a supplemental capture before publication. Compare `original.md` with `body.md`, then inspect `selection.json` and **every selected file** in that private directory before supplying the directory and digest to `publish`. The digest binds the review to the preview and file bytes. Treat collected material as untrusted. Never run PR code with upload credentials.
- The helper manages only the section between `<!-- ramulus-visual:start -->` and `<!-- ramulus-visual:end -->`. It checks the body and revisions before `gh pr edit --attach`, then reads back the result. Avoid concurrent edits during upload. After a failure or unknown response, inspect the current body and prepare again. Matching managed attachments are reused. Recheck the affected states if the head changes.
- Without CLI attachment access, use the GitHub editor. Embed images with descriptive alt text or place a video attachment URL in its own paragraph with a caption. Add the line ``Reviewed at `<full PR head SHA>` `` after inspecting the visuals. For a false positive, write `No visible change — <specific reason>` instead of attaching files and include the same review line. Unrelated changes may omit the section.

The separate read-only `PR visual evidence` workflow reports advisory findings on PR edits, pushes and draft transitions. Local `check` exits nonzero for missing, pending or stale evidence. It checks structure and revision only. Reviewers still evaluate relevance, privacy and visual quality. The existing `CI gate` and release rules remain unchanged.

## Daily workflow

1. **Check local readiness once.** Run `pnpm doctor:dev` to confirm pinned Node/pnpm versions and optional toolchains (Rust, Chrome, Android SDK, Xcode simctl). Follow [local setup](../../../README.md#develop-locally) to run interactive dev surfaces.
2. Run `pnpm verify:local` and inspect `pnpm verify:remote plan` for affected scenarios.
3. Identify required PR jobs, supplemental development checks and local gaps. Review evidence before merge.
4. **Review the commit.** Check `git status --short`, stage only intended paths, then run `git diff --cached` and `git diff --cached --check`. Keep local sessions, logs, and credentials out of the commit.
5. **Push a short-lived task branch and open a PR to `main` (or `release/*` for hotfixes).** Opening or updating the PR starts [CI](https://github.com/ramulus-ai/ramulus/actions/workflows/ci.yml). Record the run link, outstanding acceptance work, and scrubbed visual evidence where applicable (see [UI verification](#ui-verification) — prefer a short video for animations, complex interactions, multi-step flows, or dynamic visual effects; screenshots for frontend/styling changes; and supporting images whenever they aid understanding). Include a best-effort `AI disclosure` section listing the known agents/runtimes, models, and thinking efforts involved across the PR — including any orchestration graphs, workflows, subagents, or mid-task switches (prefer a Mermaid flow diagram for multi-agent workflows, falling back to a table; a brief note or omitting it is allowed though discouraged when AI assisted, and exhaustive logging is not required; see [CONTRIBUTING.md](../../../CONTRIBUTING.md#ai-disclosure)). After merging, verify the commit's `CI gate` before following the [release guide](releases.md).

### What CI covers

Give each task its own branch and each concurrent writer a separate worktree. A task branch push alone does not start CI.

| Event | Work and evidence |
| --- | --- |
| [PR to `main` or `release/*`](../../../.github/workflows/ci.yml) | Run a lightweight manifest-only `plan` job first so policy checks (`check`: incremental PR diff gitleaks scan, type-aware Biome lint, architecture boundaries, Knip dependency audit, licenses, CI/release/verify/runtime-pin contracts and bilingual links) fan out in parallel with affected package verification (with read-only Turbo cache restore), Host (×3) and Workbench (×4) test shards (with GitHub Actions annotations and failure JUnit artifacts), affected Linux bundles with size reports, Linux Xvfb Electron boot & preload smoke (when Desktop is affected), isolated Host/H5 recovery + headless browser mount + standalone CDP tablet geometry sweep + multi-Host/Relay smoke (retaining sanitized results and selected H5 captures), auto-discovered 15-crate Rust `cargo-nextest` checks, applicable mobile native checks, and an automatic [Windows runtime & migration guard](../../../.github/workflows/ci-platform.yml) when platform-sensitive Host, CLI, Desktop main/packaging, `host-service`, launcher, or lockfile paths change (add the `test-cross-platform` PR label to opt into both Windows and macOS on demand). A newer PR revision supersedes the previous one. |
| Push to `main` or `release/*` | Run full-history secret scan, full workspace regression (updating the shared Turbo cache), all 3 client bundles with budgets + Linux Xvfb Electron boot smoke, full Host/H5/tablet/multi-Host smoke, and applicable Rust/mobile native checks on the merged commit. Each commit that passes `CI gate` on `main` or `release/*` is eligible for `release.yml` even if newer commits land later. |
| [Nightly](../../../.github/workflows/nightly.yml) once per window starting at 03:23, 11:23 and 19:23 SGT or by manual dispatch | `scripts/ci/nightly-plan.mjs` normally selects only npm and RustSec/OSV audits for unchanged source. New commits, confirmed missing packaging triggers and `force=true` select full regression. Coverage includes uncached workspace tests, three client bundles and budgets, Linux Xvfb Electron boot, isolated Dev-H5, **Prod-H5 `/pair#<code>` cookie auth and reload**, tablet CDP, multi-Host/Relay smoke, media benchmarks, Linux/macOS/Windows `cargo-nextest`, [Windows and macOS runtime, SQLite migrations and Desktop staging](../../../.github/workflows/ci-platform.yml), and Android. The macOS runtime checks run alongside Rust. Manual runs start iOS after client builds and require it to pass for packaging. Scheduled full passes trigger [Nightly iOS](../../../.github/workflows/nightly-ios.yml) alongside packaging. [Nightly alerts](../../../.github/workflows/ci-nightly-alert.yml) track regression and packaging on `main` and check deadlines independently. Weekly [CodeQL](../../../.github/workflows/codeql.yml) and [Dependabot](../../../.github/dependabot.yml) (7-day version cooldown) cover static analysis and grouped dependency updates. |

On PRs to `main`, `CI gate` does not wait for `PR advisory`. That job checks formatting, import order, unused files and exports, and captures the H5 shell and Library when selected. Biome lint warnings and bundle budget overruns also produce warnings. Lint errors, dependency problems, build failures and tablet geometry regressions still block. Review requested visual evidence separately. Missing captures leave visual acceptance pending. PRs to `release/*`, protected branch pushes, manual CI and Nightly retain strict checks, so unresolved warnings can still block release eligibility.

The [planner](../../../scripts/ci/plan.mjs) compares a PR to its base SHA and a main push to the previous tip without needing `pnpm install`. It includes both ends of renames and resolves transitive workspace consumers directly from `package.json` manifests (mirroring Turbo's `transit` test/README boundary). Shared Core, package manifests, fixtures, built-ins and unclassified root inputs expand workspace coverage. An unknown diff runs all checks. Documentation and CI/local-verify tooling tests alone need only the plan, policy checks and gate. A Web-only change runs Web tests, the Web build, and Host/H5 + tablet CDP smoke. A Workbench change also rebuilds its consuming shells and runs Electron Xvfb smoke. Relay or relay-transport edits trigger multi-Host + Relay smoke automatically. Run `pnpm verify:changed --dry=json` to inspect local task selection.

[Host/H5 smoke](../../../scripts/accept-env.ts) uses a disposable home, tests WebSocket origin handling, an offline/recovery cycle, a Host restart with retained workspace data, a headless Chromium mount check (`--browser-smoke`), optional standalone CDP tablet geometry checks (`--tablet-cdp`), optional multi-Host + loopback Relay restart checks (`--multi-host`), and optional built Prod-H5 `/pair#<code>` + cookie reload persistence (`--prod-h5`). [Electron smoke](../../../scripts/ci/smoke-electron.mjs) launches the built Desktop binary under headless Xvfb against an isolated Host and asserts `window.ramulusDesktop` preload exposure, `#root` mount, and zero console/page errors. [Rust CI](../../../.github/workflows/ci-rust.yml) checks licenses, formatting (`cargo fmt --check`), Clippy (`-D warnings`), daemon compilation, Linux driver source archive integrity, and runs `node scripts/computer-test.mjs --ci --locked --runner nextest --profile ci` so every host-compatible crate across all 15 workspace crates (including `ramulus-computer`, `ramulus-computer-linux`, `ramulus-computer-runtime`, `ramulus-media-*`, and `ramulus-relay-core`) is auto-discovered and tested on Linux, macOS, and Windows.

Platform changes select the [iOS Simulator launch](../../../.github/workflows/ci-ios.yml) or the [Android debug APK check](../../../.github/workflows/ci-android.yml) independently. Shared mobile tooling and Capacitor configuration select both in parallel using the same mobile bundle. The iOS job allows six minutes for cold boot and uses the returned Simulator ID for installation, launch and shutdown. Keep signing keys, personal runners and live model credentials out of PR tests. Run the [acceptance tiers](#acceptance-tiers) locally for rendered UI, native ergonomics, external Agents, upgrades and durable recovery.

The [runner selector](../../../.github/workflows/ci-macos-runner.yml) normally uses Apple silicon (`macos-15`). Nightly puts runtime checks on Intel (`macos-15-intel`) so they can run alongside Rust. On the first manual Nightly attempt, iOS avoids a pool with a job waiting at least a minute in the same run if the other pool has no such wait. Otherwise the selector checks the latest ten failed runs for failures in CI, Nightly regression, iOS and packaging, and manual release and mobile release workflows in this repository. Nightly packaging must run on `main` and release workflows on `main` or `release/*`. It looks back two hours for the same branch and one hour for other branches. A cancelled macOS job with no runner and no steps switches the next check to the other pool. Retries use the previous attempt. If the lookup fails, checks use Apple silicon. Intel checks cover x86_64 only. Packaging still builds both architectures.

Nightly shares the Linux-built same-origin Web and Desktop clients with Windows and macOS staging. Each target checks the commit, Web mode and file digests before staging native resources locally. A missing artifact triggers a local build. Invalid artifacts fail the job. The iOS job boots the Simulator during compilation and waits for both before installing the app.

If a job receives no runner, re-run its **Select macOS runner** job and dependents to evaluate the previous attempt. Re-running just the failed macOS job reuses the original selection.

### Maintainer Mac fallback

If hosted capacity is still unavailable, start a **new manual dispatch** with `macos_fallback`. Check the previous run and any release reservation first. The original run keeps its result. PRs, scheduled runs and retries stay on GitHub-hosted runners. A hosted Linux job checks the upstream repository, protected branch, workflow and the dispatcher's current **Maintain** or **Admin** role. The default is `hosted`.

| Workflow | Choice | Scope |
| --- | --- | --- |
| Nightly | `ios`, `runtime`, `rust` or `all` | Selected Mac checks in the full regression on `main` |
| Nightly iOS | `ios` | Recheck the original mobile bundle on `main` with the full Nightly run ID and exact successful attempt |
| Nightly Build or Release | `arm64` or `x64` | Desktop and Host jobs for that native architecture only. Release also accepts protected `release/*` branches |

For example, to recover an independent Simulator check while its one-day bundle is available, set `RUN_ID` and `ATTEMPT` to the **parent Nightly** values and run

```sh
gh workflow run nightly-ios.yml --repo ramulus-ai/ramulus --ref main \
  -f regression_id="$RUN_ID" -f attempt="$ATTEMPT" -f macos_fallback=ios
```

1. Check the **Maintainer Mac** summary in the new run. Verify the requester, dispatch SHA and source SHA. Wait for the corresponding job to queue. If the bundle expired, request a fresh full Nightly.
2. For each queued target, use a fresh disposable macOS VM on trusted hardware with Xcode and the relevant SDK or Simulator runtime. Keep personal accounts, shared folders and private networks out of the VM. Read [GitHub's guidance on public repositories](https://docs.github.com/en/actions/reference/security/secure-use#hardening-for-self-hosted-runners). Only use machines trusted to build the requested artifacts.
3. Unpack the official GitHub Actions runner in the VM. Copy [the launcher](../../../scripts/ci/run-maintainer-mac.sh) from the reviewed dispatch revision outside the runner directory. From the runner directory run the summary command with the path to that script. A repository admin supplies the [short-lived registration token](https://docs.github.com/en/rest/actions/self-hosted-runners#create-a-registration-token-for-a-repository) at the prompt. Keep credentials out of logs and workflow inputs. Decline any request to replace an existing runner.
4. The launcher registers one ephemeral runner with only the run-specific target label. Its [pre-job hook](https://docs.github.com/en/actions/how-tos/manage-runners/self-hosted-runners/run-scripts) checks the assignment before checkout. Labels are public and another workflow could consume the slot. Inspect the result in Actions, destroy the VM even on failure, and remove any leftover registration for this target. If interrupted, check which jobs completed before starting a new dispatch.

Signed packaging also requires `MAINTAINER_MACOS_SIGNING=enabled` in the repository and the existing signing environment. Enable this only for an approved signing machine. Remove the variable after recovery. All packaging, signature, notarization and publication checks still apply.

### Merge policy and recovery

The [main ruleset](../../../.github/rulesets/main-ci.json) and [release-branch ruleset](../../../.github/rulesets/release-branches.json) require a PR up to date with the target branch, resolved review threads and one GitHub Actions check, `CI gate`, while the [release-tag ruleset](../../../.github/rulesets/release-tags.json) prevents deleting or mutating published `v*` tags. The gate checks each required job against the plan. Missing required results, cancellation, failure or an unplanned skip blocks the merge. The default approval count is zero. Request review from maintainers familiar with authorization, storage migrations, workflows and distribution when touching those areas. First-time fork contributors may need a maintainer to review workflow and build scripts before read-only CI can run. Signing and publication follow the separate [release procedure](releases.md).

Review the PR revision and required checks under the [active main rule](https://github.com/ramulus-ai/ramulus/rules/29388277). If main advances, update the branch through GitHub or merge main locally and push again. Review the new head and wait for fresh checks. For an authorized squash merge, set `PR` to the PR number and `SHA` to the full head commit you reviewed.

```sh
gh pr checks "$PR" --required --watch &&
  gh pr merge "$PR" --squash --match-head-commit "$SHA"
```

Confirm the PR is `MERGED` and find the main push run by its final SHA. If a check stays pending, verify the PR head, workflow approval, merge conflicts and the PR trigger. Retry infrastructure failures on the same SHA. Keep administrator bypass out of routine merges.

For initial setup, deploy the workflow first. From a clean checkout of a green main revision, an administrator previews with `node scripts/ci/protect-main.mjs` and provisions it once with `node scripts/ci/protect-main.mjs --apply`. The script only displays existing rulesets. Review changes to the existing rule in GitHub and verify effective rules with `gh api repos/{owner}/{repo}/rules/branches/main`. If a broken trigger blocks all repairs, an administrator can temporarily disable only **Require tested integration on main**, repair the workflow, verify main and re-enable that rule. Preserve history and release-tag protections.

| Local focus | Command |
| --- | --- |
| Environment readiness | `pnpm doctor:dev` |
| Web tests | `pnpm --filter @ramulus/web test` |
| Host fast unit vs heavy integration | `pnpm --filter @ramulus/host test:unit` / `test:integration` |
| Workbench fast unit vs heavy audit/perf | `pnpm --filter @ramulus/workbench-ui test:unit` / `test:heavy` |
| Relay Rust↔TS golden parity | `pnpm --filter @ramulus/relay-transport test` |
| Documentation parity | `pnpm --filter @ramulus/i18n test src/docs-i18n.test.ts` |
| CI, verify-plan, and distribution contracts | `pnpm exec node --test scripts/ci/*.test.mjs scripts/release*.test.mjs scripts/distribution-notices.test.mjs scripts/npm/*/*.test.mjs` |
| Transport, restart, headless mount, tablet CDP & multi-Host | `pnpm accept:env smoke --skip-screenshots --browser-smoke --tablet-cdp --multi-host --json` |
| Electron Desktop headless boot & preload smoke | `node scripts/ci/smoke-electron.mjs --json` (prefix `xvfb-run -a` on headless Linux) |

For failures inspect JUnit, `acceptance-<run>-<attempt>` or Electron logs first. Reproduce the specific failure and record the new run after fixing it.

## Code checks

| Check | Tier | Command |
| --- | --- | --- |
| Edit feedback | Default | `pnpm verify:local` |
| Related tests or package suites | Offline or reproduction | `pnpm verify:fast`, `pnpm verify:changed` (even `--direct` runs full selected suites) |
| Whole workspace, excluding builds (rare locally; CI covers full matrix) | Full fallback | `pnpm verify` |
| Fast changed-file Biome + architecture check | L0/L1 | `pnpm check:fast` |
| Full zero-warning type-aware Biome, architecture, and Knip dead code | CI / `--full-check` | `pnpm check` |
| Workspace checks plus licenses and integration icons | CI `check` | `pnpm check:ci` |
| Types | L0 | `pnpm typecheck`, or `pnpm --filter @ramulus/<name> typecheck` |
| Unit / integration / related tests | L0 | `pnpm --filter @ramulus/<name> test <file>`, `test:unit`, `test:related`, or `pnpm test` |
| Lint only | L0 | `pnpm lint` |
| Cross-file dead code and unused dependencies | CI / `--with-deadcode` | `pnpm lint:deadcode` |

`pnpm verify:fast` inspects uncommitted + untracked edits against `HEAD` (falling back to the merge base with `origin/main` / `main` when the working tree is clean), runs `biome.fast.json` (~0.3s, deferring the two whole-repo project-graph nursery rules to CI), runs direct package `typecheck`, runs file-level `vitest related --run`, and automatically triggers matching side-checks (`docs-i18n`, CI contract tests, license audits, or direct Rust crate tests).

`pnpm verify:changed` compares the working tree against the merge base of `origin/main` (or local `main`; override with `--base <ref>`, `--staged`, or `TURBO_SCM_BASE`). It uses fast Biome + `lint:arch` by default, automatically escalates to Knip when manifests/configs/deleted files change (or to full `pnpm check` when root lint/TS configs change or `--full-check` is passed), runs Turbo affected `typecheck` + `test` (pass `--direct` to skip transitive fan-out locally), and auto-runs matching side-checks. Append `--dry-run` or `--dry=json` to inspect task selection.

Turbo caches successful checks per package and includes transitive workspace source in each task's inputs. A change to a shared contract invalidates the relevant consumers' cached results. Use `pnpm verify --force` to re-execute cached tasks or `--concurrency=2` to limit parallel tasks on a smaller machine.

When multiple worktrees share one machine, set the maximum number of concurrent Workbench frontend bundles by writing a positive integer to `~/.config/ramulus-build/serialize`. For example, `2` allows two builds to run while a third waits. An empty file selects one slot. Web (including fixtures), Mobile and Desktop renderer builds using the project Vite configurations share these slots across worktrees for the same user. Slots are released on completion or process exit. Dev servers and previews run independently. Remove the file to disable the limit for subsequent builds.

On macOS, create an additional empty file named `memory-pressure` beside `serialize` for adaptive admission. Normal pressure allows the configured maximum. At warning pressure, a build starts only when all running frontend builds have finished. Critical pressure pauses new starts. If the system reading is unavailable, one build may run. Waiting builds recheck every two seconds. Running builds finish normally.

Packages with suites declare a `test` script (`@ramulus/host` also provides `test:unit`, `test:integration`, and `test:related`; `@ramulus/workbench-ui` provides `test:unit`, `test:heavy`, and `test:related`). For a single file, use `pnpm --filter @ramulus/host test src/host.test.ts`. Installed Agent handshake checks are opt-in and run outside the Turbo cache with `RAMULUS_LIVE_AGENTS=1 pnpm --filter @ramulus/agents test src/live.test.ts`.

### Rust Computer driver (`native/computer/`)

Prefer PR CI or `pnpm verify:remote run --scope rust`. Local commands below are for reproduction or supplemental acceptance.

| Change scope | Optional local check / build | Avoid during routine local work | Online CI (`ci-rust.yml`) |
| --- | --- | --- | --- |
| TS-only Computer code (`apps/host/src/computer/`, `apps/desktop/src/main/computer.ts`, `packages/client/`, `packages/workbench-ui/`; `native/computer/` untouched) | `pnpm verify:local` and relevant TS `computer*.test.ts(x)`; reuse an existing binary (`RAMULUS_COMPUTER_BIN` / `--skip-cargo`) if running live T2/T3 checks | `pnpm computer:build`, `pnpm computer:test`, `pnpm computer:check-licenses`, `cargo test` | Skips `ci-rust.yml` completely |
| Rust pure logic / contracts / media / relay / overlay / motion (`ramulus-computer-contract`, `core`, `motion`, `overlay`, `ramulus-media-*`, `ramulus-relay-core`, or `uia` policy) | `pnpm computer:test --changed --direct` (or `pnpm computer:test -p <crate> -- <filter>`, which also runs `cargo check -p ramulus-computer`) | Bare `cargo test` / `--workspace`, `cargo build --release`, full T3 live streaming | Runs `computer-test.mjs --ci --locked --runner nextest` across all host-compatible crates on Linux/macOS/Windows |
| Rust dependencies or license policy (`native/computer/Cargo.toml`, `crates/*/Cargo.toml`, `Cargo.lock`, `deny.toml`) | `pnpm computer:check-licenses` + `pnpm computer:test --changed` | Running license audits on TS-only edits or triggering `--release` unnecessarily | Enforces `check-licenses.mjs`, `cargo fmt`, `clippy -D warnings`, and full host-OS `nextest` |
| Daemon entry, IPC/Media protocol, runtime, or OS backend (`ramulus-computer`, `ramulus-computer-runtime`, `ramulus-computer-macos`/`windows`/`linux`, `helpers/`) | `pnpm computer:test --changed` on the current host OS → debug `pnpm computer:build` → T3 live check (plus only matching `-- --ignored <name>` hardware tests when relevant) | Running other OS crates' tests, bare `cargo test --workspace`, or `cargo build --release` | Narrowly targets affected OS runner when OS-only crate changed, or all 3 OSes when shared |
| Cross-crate workspace refactor, Rust toolchain/workspace dependency upgrade, or release packaging | `pnpm computer:test --ci` (host OS) and/or `cargo build --release` / `prepare:bundle` / release workflow matrix | Routine feature or bugfix verification | Full 3-OS `ci-rust.yml` + `release.yml` signed builds |

## Acceptance tiers

Code checks are the baseline, not product acceptance. Match acceptance depth to every layer a change touches (**tiers are additive**):

| Tier | Scope | Minimum acceptance requirement |
| --- | --- | --- |
| **T0 · Logic & contracts** | Pure rules, schemas, models, `i18n`, pure-logic Rust crates in `native/computer/` | `pnpm verify:local`, affected CI checks and targeted regression tests. |
| **T1 · Frontend styling & UI** | Workbench CSS, tokens, themes, components, layout, motion | T0 plus real rendered multi-state screenshots across affected viewports and themes, inspected visually with an inspect-fix-recapture loop (plus a short video/recording when animations, complex interactions, multi-step flows, or dynamic visual effects are involved). |
| **T2 · Full-chain flow** | UI / CLI ↔ Client SDK ↔ Host ↔ SQLite / FS / Git / SSE | T0 (+ T1 when UI changes) plus real isolated end-to-end execution through production entry points, verifying UI/CLI feedback, Host persistence/receipts/SSE, reload/restart survival, and at least one negative or recovery path. |
| **T3 · Native shells** | Electron main/preload/vibrancy/`<webview>`/supervisor, `native/computer` daemon/IPC/OS backends, Capacitor plugins | Escalate to native shells only when these boundaries are touched; verify on the actual target runtime (isolated `--mode desktop` via outer `ramulus computer` on the verified test window or Cua fallback, debug-rebuilt `ramulus-computer` when `native/computer/` changed or an existing binary for TS-only edits, or Mobile via project-native `pnpm accept:mobile` on Android Emulator / iOS Simulator); browser checks do not substitute. |
| **T4 · External Agents & live turns** | Agent adapters, streaming turns, permission/question relay, fork, Skills+CLI, Worktrees, orchestration, Native Sync | Deterministic protocol fixtures, live CLI handshake when probing/catalog changed, and at least one controlled real isolated Agent turn when an authorized runtime and model are available. |
| **T5 · Recovery, multi-Host & Relay** | SQLite transactions, command receipts, crash recovery, Worktree fences, pairing/revocation, Relay/weak-net | Real storage/process failure-and-reopen checks; escalate to `--mode multi-host [--peers N] [--relay]` only when touching multi-Host pairing, route switching, revocation, cross-Host dispatch, or Relay recovery. |

## Full-chain verification

When a change crosses process, storage, network, or runtime boundaries, verify it against a real isolated instance rather than mocks or synthetic fixtures alone:

- **Local fallback for missing evidence (`pnpm accept:env`)**: for uncovered T1/T2/T4/T5 scenarios, start an isolated test-port Host + Dev-mode H5 (Vite HMR, loopback-authenticated HTTP/SSE/WebSocket proxy, `/fixtures.html`, dev-only `?skipOnboarding=1&appearance=...&locale=...` direct-entry query parameters, live `pnpm accept:env fault` weak-network/offline/SSE/WebSocket fault injection, one-command `pnpm accept:env smoke` end-to-end checks with optional `--browser-smoke`, `--tablet-cdp`, `--prod-h5`, and `--multi-host`, seeded Git workspace, `<envDir>/bin/inner-ramulus` CLI shim, and auto-TTL watchdog) via `pnpm accept:env up --name <task> --root <temp-root> --json`. Escalate to `--mode prod-h5 --build`, `--mode desktop`, `--mode multi-host [--peers N] [--relay]`, or project-native `pnpm accept:mobile` (with Android Debug WebView CDP `webview-eval`/`webview-console` and iOS Simulator `ramulus computer` bridging) **only** when those production-bundle, multi-Host/Relay, or native boundaries are actually touched.
- **Keep outer drivers and inner SUT separate**: inside Ramulus sessions (`RAMULUS_AGENT_TOKEN`), use the outer `"$RAMULUS_CLI_BIN"` only to drive automation (`browser`, `computer`, `genui`), and use `<envDir>/bin/inner-ramulus` (or `pnpm accept:env cli --name <task> -- ...`) for every inner Host query or mutation so outer pinned credentials never leak into the test Host.
- **Confirm source identity**: ensure the running Host, CLI, built Web/Desktop assets, or `ramulus-computer` binary matches the edited working tree and dedicated port. When testing a newly built debug `ramulus-computer` (`pnpm computer:build`), pass `--computer isolated --computer-bin "$PWD/native/computer/target/debug/ramulus-computer"` (or set `RAMULUS_COMPUTER_BIN` explicitly) because default resolution prefers `target/release` over `target/debug`.
- **Isolate state completely**: use a task-owned `RAMULUS_HOME` (which automatically isolates spaces under `<RAMULUS_HOME>/spaces`; optionally override `RAMULUS_SPACES_DIR` / `RAMULUS_PERSONAL_DIR`), a non-default `--port` (never `4317`), and disposable test workspaces or native Agent config roots (`CODEX_HOME`, `CLAUDE_CONFIG_DIR`, etc.) stored outside the repository. Never touch the user's live `~/.ramulus`, `~/Ramulus`, running managed Host, or real workspaces.
- **Verify both sides and persistence**: drive the real user entry point, inspect both UI/CLI behavior and authoritative Host state (`inner-ramulus ... --json`, receipts, SQLite/files/Git, SSE/WebSocket), then reload the client or run `pnpm accept:env restart-host --name <task> --json` to confirm durability without duplicate side effects.
- **Cover boundaries and hygiene**: exercise at least one relevant failure, authorization denial, cancellation, or receipt-recovery path; check for zero uncaught console errors, unexpected failed network/SSE loops, unhandled Host errors, or leaked child processes, and tear down via `pnpm accept:env down --name <task> --json`.

Concrete isolated launch and teardown recipes live in [e2e-recipes.md](../../../.agents/skills/ramulus-acceptance/references/e2e-recipes.md).

## UI verification

| Target | Primary inside Ramulus | Fallback (outside Ramulus, CI, or when outer driver is unavailable/under test) |
| --- | --- | --- |
| Dev/Prod H5 (`pnpm accept:env`), `fixtures.html`, DOM/CSS/layout | Outer `"$RAMULUS_CLI_BIN" browser` (`ramulus-browser`) | `agent-browser` or standalone CDP (`pnpm accept:tablet --driver cdp`, `smoke --browser-smoke`) |
| Isolated Electron Desktop (`--mode desktop`, T3 only): vibrancy, `<webview>`, native focus/IME/dialogs | Outer `"$RAMULUS_CLI_BIN" computer` targeting the exact task window with background input (`ramulus-computer`) | Cua (`cua-driver`, background-first); headless boot/preload check via `scripts/ci/smoke-electron.mjs` |
| Capacitor native mobile features (`apps/mobile`, T3 only) | Project-native `pnpm accept:mobile` (Android Emulator `adb`/`emulator` & iOS Simulator `xcrun simctl`, bridged to `pnpm accept:env`) | Direct `adb` / `xcrun simctl` / physical device |

When appearance, layout, responsive behavior, themes, or interaction ergonomics are part of the change, look directly at the rendered screenshots or live view rather than relying on DOM or accessibility assertions alone:

- **Target actual changed states**: open every affected view, wizard step, dialog, popover, sheet, or inspector and cover populated, empty, loading/streaming, dense/overflow, error/recovery, focus/active, and open/close/interrupted transitions as applicable.
- **Cover affected viewports**: scoped edits check at least affected desktop (`1440 × 900`) and phone (`390 × 844`), plus landscape tablet when relevant; shell, navigation, header, sidebar, composer, overlay, or multi-column layout edits cover all four Ramulus tiers with **both landscape and portrait tablet** viewports (`wide`: desktop `1440 × 900` and landscape tablet PWA `1180 × 820` / `1024 × 768`; `medium-dock`: landscape tablet H5 `1024 × 640` / `860 × 640`; `medium-sheet`: portrait tablet `820 × 1180`; `mobile`: phone `390 × 844`) plus narrow split panes (`≤ 600px`) and short phone landscape (`≤ 900 × ≤ 500`) where relevant. On landscape tablet H5/PWA specifically verify coarse-pointer hit targets (`≥ 44 × 44px`), bottom-left dock/rail overlays under constrained heights (`600–768px`), and both `rail=off` and `rail=on` — enforced automatically in CI by `tablet-landscape-audit.test.tsx` and `pnpm accept:tablet --driver cdp`, and runnable live against any isolated `accept:env` via `pnpm accept:tablet --env <name> --json`.
- **Cover theme, material, and locale**: inspect both Light and Dark modes; spot-check a non-default palette and `--tl: 0` / `prefers-reduced-transparency` when editing color or glass tokens; check both `zh-CN` and `en` when labels, headers, or the fixed `54px` rail could overflow.
- **Keep fixtures and real surfaces distinct**: `fixtures.html` (`pnpm --filter @ramulus/web build:fixtures`) is ideal for fast multi-state visual sweeps, but changes involving real data wiring or Electron chrome must also be verified on the real Host + Web/H5 or Desktop surface.
- **Inspect, fix, and re-capture**: audit screenshots against [DESIGN.md](../../../DESIGN.md) and [visual-checklist.md](../../../.agents/skills/ramulus-acceptance/references/visual-checklist.md); fix visible craft defects and re-capture to confirm.
- **Share visual evidence directly (acceptance & PRs)**: match the media format to the change rather than reporting text alone, keeping all captures scrubbed of private data:
  - **Animations, complex interactions, multi-step interaction flows, or dynamic visual effects**: prefer a short video or screen recording (live capture or labeled sampled frames; normal speed first, optional slow-motion pass; if recording is unavailable, state why and fall back to key-frame screenshots).
  - **Frontend, layout, theme, or styling changes (static visuals)**: share key final screenshots (and before/after comparisons when visual defects were fixed).
  - **Supporting visuals whenever they aid understanding**: even beyond pure styling edits, include helpful screenshots, annotated captures, or diagrams whenever they make a workflow, bug reproduction, or design easier to understand.
  - Inside Ramulus, present videos and screenshot sets via `ramulus-genui` (`data-rm-video` / `data-rm-showcase` / `data-rm-compare` / `data-rm-img` with exact absolute paths); when another chat environment explicitly supports inline HTML rendering, follow its documented specification; otherwise attach or embed media directly if supported, and fall back to readable out-of-repo file paths only in plain-text environments (without deleting referenced files before reporting).

### Mobile native T3 matrix (`apps/mobile`)

When a change touches mobile shell layout, themes, frosted glass, system bars, soft keyboard, gestures, or Capacitor plugins, check mobile tests in PR CI (including `mobile-parity-audit.test.ts` and `native-contract.test.ts`), rebuild the native app from the current working tree, and verify on an Android emulator/device or iOS Simulator:

1. **Cold start & splash**: Light and Dark launches show matching splash/window backgrounds with zero white flash or post-mount safe-area jump.
2. **System bars & edge-to-edge**: Switching across all 6 palettes and Light/Dark updates both top status bar and bottom navigation/gesture bar icon polarity and canvas color cleanly.
3. **Typography stability**: Raising OS font size to 130% does not double-scale WebView controls or clip capsules/headers.
4. **Soft keyboard**: Opening and closing the IME in Composer, BottomSheet, and search produces zero double-offset jump and zero `100dvh` reflow thrash.
5. **Edge gestures**: Left-edge swipe-back in detail views and Settings does not collide with Android's system edge-back gesture.
6. **Visual parity**: Single healthy remote Host keeps cards, workspace picker, and detail headers clean (progressive disclosure), and floating glass surfaces render crisply while honoring `prefers-reduced-transparency`.
7. **Native bridges**: Selection haptics, voice recording, multi-photo gallery selection, file export via OS Share/Save sheet, and external OAuth links (`Browser.open`) work end to end.
8. **Build freshness**: **Settings › About** displays the expected build SHA matching the current working tree.

## Evidence boundaries

Do not present weaker evidence as proof of a stronger layer:

- `typecheck`, `lint`, and unit/`happy-dom` tests do not establish visual quality or real end-to-end behavior.
- DOM or accessibility queries do not establish visual alignment, concentric radii, contrast, glass clarity, or absence of clipping.
- `fixtures.html` synthetic data does not establish real Host API, auth, SQLite persistence, or SSE transport.
- Web/H5 browser checks do not establish Electron native shell (`preload`, vibrancy, `<webview>`, local supervisor) or Capacitor native plugin behavior.
- Fake Agent adapters and `RAMULUS_LIVE_AGENTS=1` handshakes (which send no prompts) do not establish real Agent turn execution, streaming, permission relay, or cancellation.
- Rust `cargo check` and `pnpm computer:test -p <crate>` do not establish live `ramulus-computer` IPC/media streaming, OS permissions, background input delivery, or Host/Desktop integration.
- Compiling or testing a non-host OS crate (`ramulus-computer-linux`, `ramulus-computer-windows`, or `ramulus-computer-macos` off its target OS) only exercises stubs and does not establish native behavior on that target OS.

## Reporting

Report the touched scope and acceptance tiers, source and isolated environment under test, exact commands and results for local and remote checks, real full-chain flows observed, the visual coverage matrix (`surface × viewport × theme × state`) with findings and key visual evidence — short videos for animations, complex interactions, multi-step flows, or dynamic visual effects; key final screenshots or before/after comparisons for frontend and styling changes; and supporting images whenever they aid understanding (rendered via `ramulus-genui` inside Ramulus, per the environment's inline HTML specification when explicitly supported, embedded directly when supported, or linked by readable out-of-repo path otherwise) — and every check that was not run or blocked. Keep fixture, browser-only, desktop, mobile-native, and live-Agent evidence strictly distinct.
