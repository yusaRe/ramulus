# Ramulus Nightly builds and updates

[简体中文](../../zh-CN/engineering/nightly-builds.md) · [Documentation](../index.md) · [Verification](verification.md) · [Releases and app updates](releases.md)

**Internal rehearsal is the default.** [Nightly](../../../.github/workflows/nightly.yml) runs the regression matrix. [Nightly Build](../../../.github/workflows/nightly-build.yml) qualifies the exact revision, then uses the [same packaging workflow](../../../.github/workflows/package.yml) as [Release](../../../.github/workflows/release.yml). Public Nightly downloads require a separately approved destination. The existing official release permissions and human approvals stay in force.

The goal is to let people try new commits from `main` each day after a full regression pass. They can run Ramulus and Ramulus Nightly together, then return to their original app and data. If a build fails, the last working installer remains available.

## From regression to installers

Keep one schedule and two workflows that can be retried independently. Nightly and official releases share platform packaging steps. Each caller selects its version, app identity and distribution destination. A signing timeout then requires only a packaging retry, and regression jobs need no signing or distribution permissions.

```mermaid
flowchart TD
    A["nightly.yml · Scheduled or manual"] --> B{"Full regression passed?"}
    B -->|No| C["Keep last working build"]
    B -->|Yes| D["nightly-build.yml · Verify commit and build history"]
    D -->|New commit| E["package.yml · Shared packaging and checks"]
    F["release.yml · Maintainer request"] --> E
    E -->|Nightly| G["Downloads, update feeds and hosted Web"]
    E -->|Stable / Beta| H["Draft and human publication"]
```

### Singapore schedule

Check once per eight-hour window starting at **03:23, 11:23 and 19:23 SGT**. GitHub Actions keeps the UTC schedule `23 3,11,19 * * *` and adds `7 6,14,22 * * *` and `47 0,8,16 * * *` to cover delays. Only the earliest scheduled run created in each window can select work. Pin its upstream revision and keep UTC timestamps in build records.

[GitHub Actions schedules](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#schedule) can slip or be missed. The 14-day report tracks scheduling delay, regression, packaging and public checks separately. It measures punctuality at 08:00, 16:00 and midnight the following day in Singapore. The [watchdog](nightly-recovery.md#scheduled-checks) checks for missing results at 12:53, 20:53 and 04:53 the following day.

### How often to run the full matrix

Each scheduled run can trigger packaging after a full pass. [PR checks](../../../scripts/ci/plan.mjs) follow the affected packages. Every [push to `main`](../../../.github/workflows/ci.yml) already runs workspace tests, three client builds and integration smoke tests. The full Nightly matrix adds cold-cache type checks and tests, production H5 pairing, Windows and macOS runtime and migration checks, and native mobile checks. Continue dependency audits even on days without a new commit.

An unchanged verified revision normally needs only the audits. If the build history confirms that the scheduled regression never triggered packaging, the next slot runs a full regression again. Existing builds keep their own recovery path. An unavailable history is insufficient evidence to repeat a delivery.

For scheduled full runs the gate records `Record independent Nightly iOS verification`. The [Nightly iOS workflow](../../../.github/workflows/nightly-ios.yml) checks the same source SHA and mobile bundle in parallel with packaging. Before requesting a Simulator runner, an automatic check gives the matching Apple silicon Desktop job up to four minutes to acquire a runner. It proceeds immediately on assignment, a terminal result or an unavailable queue. Manual checks skip this wait. The workflow has read-only access and no signing credentials. No iOS package ships through Nightly. A Simulator failure remains visible in its own workflow. A manual regression still needs the inline iOS checks to qualify for packaging.

If both hosted Mac pools are unavailable, use the [maintainer Mac fallback](verification.md#maintainer-mac-fallback). A separate Nightly iOS dispatch can reuse an eligible run while its bundle is available. It cannot satisfy a failed inline check or authorize packaging.

The [December 16](https://github.com/ramulus-ai/ramulus/actions/runs/49758488594) and [December 17](https://github.com/ramulus-ai/ramulus/actions/runs/49946343014) scheduled runs both failed dependency audits after the same revisions passed push CI. The former also failed during production H5 testing. [PR #127](https://github.com/ramulus-ai/ramulus/pull/127) addressed the audit threshold and browser navigation timing in that run. Count reproducible product regressions separately from audit findings, test failures that disappear on retry, and unavailable runners.

- For a risky migration or desktop runtime change, request Windows and macOS checks with `test-cross-platform` before the next PR run. For a change to production pairing or a lockfile, consider adding the relevant smoke test or audit to CI. Recheck a blocking fix as soon as it lands.
- Each run uses the [Nightly baseline](../../../scripts/ci/nightly-plan.mjs) to select checks. The [watchdog](../../../.github/workflows/ci-nightly-alert.yml) evaluates each result independently.

### Which commits qualify

The [planner](../../../scripts/ci/nightly-plan.mjs) can select dependency audits alone for unchanged source. A manual run in `full` mode can omit cross-platform or iOS checks. The [Nightly gate](../../../scripts/ci/nightly-gate.mjs) requires success only for selected jobs. Packaging therefore needs to verify the checks that actually ran.

| Regression result | Packaging decision |
| --- | --- |
| Scheduled run on upstream `main`, complete matrix passed, commit has no published build | Start one build for that commit |
| Supplemental checks, `audit-only`, reduced manual matrix, failed or cancelled checks, or unknown origin | Skip packaging, record why and keep current downloads |
| Full manual regression passed | Allow a maintainer to request packaging for that run with the same checks |
| Already distributed commit or one superseded by a newer commit | Skip duplicate events and prevent late jobs from replacing newer builds |

1. **Verify the upstream run.** `nightly-build.yml` listens for `workflow_run` with activity type `completed`. Verify that the run and source commit belong to `ramulus-ai/ramulus`. Check workflow identity, branch, event, run ID, attempt and conclusion against GitHub. Compare each required result with a trusted full plan, including all clients, test shards, cross-platform checks and mobile jobs. Stop if evidence is missing. Only a full pass from a scheduled run or a manual run explicitly selected for packaging may advance the baseline used to skip a later full regression.
2. **Pin the source.** Read the upstream `head_sha` and verify it belongs to upstream `main` history. Every packaging job checks out and verifies that SHA. If `main` advances from A to B during regression, package A and leave B for its own regression. The downstream workflow's default `GITHUB_SHA` may already point to B.
3. **Share packaging.** Extract platform builds, native smoke tests, signature checks and checksum generation into `package.yml`, callable only through `workflow_call`. Callers supply the verified commit, version, app identity, target matrix and signing policy. Rebuild from the pinned source so jobs with signing access never execute files uploaded by regression jobs. Scope permissions to each job. Callers own distribution and draft creation.
4. **Retry independently.** Record separate run links, the commit and the failing stage for regression and packaging. A packaging retry can reference the original regression run even when the main branch has no new commits. Repeat full regression if the evidence has expired. A packaging failure leaves the regression result intact and does not block an official release.

Before reserving a version, automatic Nightly packaging checks both queued and running full, Host-only and mobile release workflows for unassigned hosted macOS jobs. If so, it checks again every 20 seconds for up to two minutes. It proceeds when the queue clears, the wait expires or the queue cannot be read. Manual builds go straight to reservation. This check never cancels a run. Automatic cleanup of older builds requires successful distribution and a successful public check. When main advances during a failed build, the alert identifies the new tip and explains why the old source cannot retry automatically.

Nightly uses the same macOS Computer driver profile as [Stable and Beta](releases.md#release-scopes). Compare the build time and unsigned driver size in the job summaries separately for arm64 and x64, taking the Rust cache result into account.

## Versioning and official releases

Derive the target `X.Y.Z` from the [official version selection rules](../../../scripts/release-version.mjs). Use the target of an open Beta series or the next patch otherwise. Nightly uses `X.Y.Z-nightly.N`, where `N` increases across target versions. Display the build date and commit SHA separately.

| Event | Package version | Outcome |
| --- | --- | --- |
| Published Stable | `0.1.1` | The next default target is `0.1.2` |
| Two commits pass regression | `0.1.2-nightly.137` → `0.1.2-nightly.138` | Only Nightly users receive the update |
| A maintainer selects the same commit for Beta | `0.1.2-beta.1` | Rebuild for Beta and apply its signing policy |
| Stable ships | `0.1.2` | Existing Stable and Beta update rules still apply |
| Next Nightly build | `0.1.3-nightly.139` | The target advances and the sequence continues |

- Allocate one version for all platforms at the start of a build. Desktop, its bundled Host, CLI and bundled Web share the version and SHA. Retry distribution with the original verified files. A rebuild gets a fresh number. Gaps are valid and distributed versions are immutable. Native build numbers must also meet each platform's length, range and ordering constraints.
- **Filter by channel before comparing versions.** SemVer orders `0.1.2-nightly.138` after `0.1.2-beta.1`. Picking the highest version across channels could offer Nightly to Beta users. Preserve the official tag grammar, parse Nightly separately and use consistent comparisons in Desktop and Host.
- Only [ramulus-ai/nightly](https://github.com/ramulus-ai/nightly/releases) receives `vX.Y.Z-nightly.N` tags and prereleases. Keep official tags, Latest, npm versions and approvals unchanged in the source repository.

## Hosted and bundled Web

Build the [hosted Web clients](releases.md#hosted-web) and the bundled client from the shared Workbench. Choose the site by the version you need. Nightly remains unavailable until the protected distribution and its domain are enabled.

| Entry point | What ships | Update boundary |
| --- | --- | --- |
| `ramulus.app` | Production PWA promoted by a maintainer, retaining UTC calendar versions `YYYY.MM.DD.n` | Keep the existing promotion and rollback process. Finishing Nightly has no effect on production |
| `beta.ramulus.app` | Rolling preview of `main` that may be ahead of or behind the day's Nightly | Show the actual Web version and SHA. Avoid claiming it matches a particular verified installer |
| `nightly.ramulus.app` | Remote PWA from the same verified revision, version, build time and release summary as the installers | The current Nightly index controls rollout and withdrawal. The PWA can be installed separately |
| Same-origin Web on a Nightly Host | Same commit and Nightly version as its Host | Updates with that Host and can reproduce version-specific behavior |

The [Web client](../../../apps/web/README.md) and its connected Host can use different channels. Show the active Web build and selected Host version separately in About & Updates. Use advertised Host capabilities to decide which features are available. Explain which side needs an update when incompatible. Refreshing the PWA leaves the Host in place. Scope pairing, caches, drafts and service workers to their origins. Authorize access separately on a new origin. Official invitations from Nightly select the Nightly origin. Production invitations and custom relay origins retain their existing destinations.

The [Web Worker](../../../infra/releases-worker/nightly-web.mjs) serves the current HTML, service worker, manifest and icons from a verified [resource catalog](../../../scripts/release-nightly-web.mjs). It may read hashed chunks from retained versions for older tabs. A withdrawal changes the next network response. An installed offline client keeps its local shell and drafts until it reconnects and applies a refresh. Verify both open tabs, interrupted updates and offline startup before promotion.

## Side-by-side installation and data boundaries

Stable and Beta share the existing Ramulus installation. Nightly has a distinct icon and name. Installing, launching, updating or removing either app preserves the other app and its system registrations.

| Identity or resource | Ramulus (Stable / Beta) | Ramulus Nightly |
| --- | --- | --- |
| Desktop application ID | `dev.ramulus.desktop` | `dev.ramulus.desktop.nightly` |
| Default home | `~/.ramulus` | `~/.ramulus-nightly` |
| Default user spaces | `~/Ramulus` | `~/.ramulus-nightly/spaces` |
| OS deep links and command | `ramulus://` and `ramulus` | `ramulus-nightly://` and `ramulus-nightly` |
| Managed local Host | Existing service and port | Separate service, control endpoint and listening port |

Establish the distribution identity before resolving [data paths](../../../packages/host-service/src/paths.ts), acquiring the single-instance lock or registering protocols. Isolate install paths, uninstall identifiers, OS permissions, Electron profiles and update caches, Host services, pairing records and `host.db`. If an environment override, symlink or port causes a collision, ask the user to resolve it. Never take over the other service or write to its home.

The managed Nightly Desktop Host defaults to port `24784`. The standalone Host uses `ramulus-host-nightly`, port `24317` and the private profile `~/.ramulus-host-nightly/<port>`. Portable Linux has a separate service unit. See the [standalone Host instructions](../../../scripts/npm/host/README.md).

Desktop and Host record `official` or `nightly` in `<RAMULUS_HOME>/.ramulus-distribution` on first startup. Stable and Beta share the official profile. Nightly rejects unmarked homes containing an existing Host database or Electron state. If a custom home conflicts, choose an empty directory and keep the original profile intact. Port recovery can switch to a free port. Only a verified supervisor of the same application and OS user can be stopped through `takeover_port`. Native account callbacks use the initiating app’s protocol. Android reserves `ramulus.app/pair` and `ramulus.app/invite` for the official app.

### Nightly icon

Keep the two-leaf silhouette and desktop margins. Place a warm gold crescent above the leaves and retain the indigo background in both appearances. The crescent gives users a cue beyond color. At small sizes, keep the full app name alongside the icon so a channel mark cannot be mistaken for a notification badge.

| Ramulus light | Ramulus dark | Ramulus Nightly |
| :---: | :---: | :---: |
| ![Light icon](../../../design/assets/brand/ramulus-app-alabaster.png) | ![Dark icon](../../../design/assets/brand/ramulus-app-obsidian.png) | ![Nightly icon](../../../design/assets/brand/ramulus-app-nightly.png) |

Run `pnpm --filter @ramulus/mobile generate:icons` on macOS to regenerate the PNG, ICNS, ICO and Android resources. Keep the crescent and leaves in the same coordinate system. The desktop tile includes margins. Apple touch icons and maskable PWA icons fill the canvas so the system can apply its own shape. The PWA also needs separate transparent and monochrome icons.

[Browser SVG](../../../design/assets/brand/ramulus-app-nightly.svg) · [1024 px PNG](../../../design/assets/brand/ramulus-app-nightly.png). Desktop also uses the [macOS icon](../../../design/assets/brand/ramulus-nightly.icns) and [Windows icon](../../../design/assets/brand/ramulus-nightly.ico).

### Migration and sync

On [first launch](../../assets/nightly/first-run.gif), start with an independent profile, import preferences once or connect an existing Host. Continuous sync requires a separate choice of categories and destination. Signing in alone never authorizes uploads.

| User goal | Recommended path | Boundaries |
| --- | --- | --- |
| Bring themes, typography and editor preferences | Reuse export and import in [Sync & data](../../../packages/workbench-ui/src/settings/DataPage.tsx). Preview differences using the [existing format](../../../packages/workbench-ui/src/state/ui-store.ts) and apply the selection | Accept supported fields only. Keep the previous settings for undo and list skipped unknown fields. Device permissions, update channel and sign-in state stay local |
| Continue existing projects and conversations | Explicitly pair the original Host and confirm workspace scope and read/write access. That Host supplies history and executes actions | Both clients work on live data. Edits, messages and commands have real effects. Sessions created on a separate Nightly Host still belong to it |
| Keep portable configuration in sync | Reuse [encrypted cloud sync](../../../packages/workbench-ui/src/model/use-cloud-e2ee-sync.ts) for preferences, Host aliases, Library entries, Companion personas and workspace blueprints. Opt in by category and show direction and conflicts before the first write | Personas omit private memory and blueprints omit project files. Suspend Host preference sync while cloud sync owns preferences. Confirm conflicting edits and keep local copies after disconnecting |
| Test Host migrations or new features | Use a separate Nightly Host and working copy. If history import is introduced, start with a read-only archive that can be previewed and safely imported again | Never copy or merge a live `host.db`, service identity, credentials, pairing grants or native Agent sessions between installations. Keep imported automations disabled by default to prevent duplicate execution |

Nightly Desktop, Android and Web use a separate encrypted vault per account under `/v1/nightly/sync`. Stable and Beta continue to use `/v1/sync`. The two vaults share the account quota and explicitly registered Host directory. Each has its own key, consent, records, cursors, deletion markers, reset generation and one-time device handoffs. Clearing or resetting the Nightly vault affects only that vault. Deleting the account removes both vaults. Deploy the additive Cloud migration and matching writer first. Older servers must fail closed. Data from early experiments in the shared vault stays there. Import portable settings explicitly to start a new profile.

[Encrypted sync](../../../packages/client/src/e2ee-sync.ts) starts paused on Nightly with all categories off. Confirm the first download, then separately authorize uploads. Adding a category requires both steps again. Unselected categories stay out of pulls, uploads and deletions. Nightly scopes cached portable records by account. Pausing, locking the vault, changing accounts or changing the selection stops outstanding work before the next write. Pausing preserves local and shared data. A locked vault retains ownership of preferences until you pause cloud sync or deselect preferences.

![Nightly in pull-only mode on a tablet and the separate upload confirmation on a phone](../../assets/nightly/sync-consent.jpg)

The API carries six namespaces. Both Workbenches offer the five categories with active producers and restore paths. Prompt templates remain a protocol category until their editor supports restoration. A read-only conflict keeps the encrypted remote revision and a local digest across restarts. Keeping a local copy never grants upload permission. Applying a cloud copy requires the same reviewed versions. Only an authenticated deletion marker can remove a local record.

In [Host preference sync](../../../packages/workbench-ui/src/model/use-prefs-sync.ts), Nightly can pin a local or paired Host. Disconnection keeps that choice. Preview a pull, select groups and review skipped fields. You can undo a file or Host import once during the current session while preserving later edits. Two-way sync requires a compatible Host advertising `preferences-v1`, permission to operate and separate confirmation of the reviewed revision. A conditional PATCH sends `baseRevision`. If the Host replies with `409 preferences_changed`, sync pauses for review. Older Hosts allow one-time import of compatible fields only.

[VS Code](https://code.visualstudio.com/docs/configure/settings-sync) separates Stable and Insiders sync services by default and lets Insiders users select the Stable service. [Firefox](https://github.com/mozilla-firefox/firefox/blob/main/toolkit/profile/docs/changes.md#profile-per-install) assigns profiles per installation to protect against older builds opening newer profiles. Ramulus must also account for running Agents and scheduled tasks. Connect to the original Host for continuity and keep database migration trials isolated.

## Downloads and updates

### What users see

- **Ramulus** retains the Stable / Beta selector and offers a separate Nightly install from About & Updates. Existing installations, update preferences and pending downloads stay intact.
- **Ramulus Nightly** shows its fixed Nightly channel, version, build date, short SHA, changes and a link to download Ramulus. New installed Desktop profiles download updates automatically and install on quit. Existing profiles keep their settings. Desktop checks after 10 seconds and every 15 minutes thereafter. A user-initiated check only shows the result. Reminders, pause and unsaved-edit protection still apply.
- **Bundled Host** ships with Nightly Desktop. A [signed release policy](releases.md#signed-release-policy) can separately authorize a same-minor patch from the current Nightly manifest. Without that rule, the bundled Host continues to follow Desktop. Switch when idle using the existing service flow and respect a deliberate stop. Check protocol and database compatibility before switching and retain the migration backup. On startup failure, restore the previous executable only if it passes a read-only check of the current database. If a migration prevents recovery, preserve the data and direct the user to a fixed build. See [Host recovery](../architecture/host-continuity.md#database-migration-and-recovery).

### Update sources and files

Immediately before installation, Desktop rechecks the release, the selected archive and its digests, then saves the installation attempt privately. If saving fails, the app keeps running. On restart, Desktop compares version, commit, channel and architecture, even for two packages from the same commit. It records the Host health separately. Unchanged, unexpected or unverifiable installations require review before automatic installation can resume.

The [Desktop updater](../../../apps/desktop/src/main/updater.ts) reads platform manifests. The [Host updater](../../../packages/host-service/src/maintenance-feed.ts) selects compatible archives independently. Bind both to the installed app's identity. Ramulus keeps its GitHub update source and `channels.json`. Stable accepts newer Stable versions. Beta can also accept a newer Stable release. Ramulus Nightly accepts only newer Nightly builds from its dedicated HTTPS feed. If that feed is unavailable or invalid, keep the installed version and offer a retry. Never fall back to the official feed or downgrade automatically.

The Worker exposes the following paths under `releases.ramulus.dev/nightly/`.

| Path | Purpose |
| --- | --- |
| `manifest.json` | The fixed download page reads the current build here. Include channel, version, full SHA, regression and packaging run IDs, build time, change summary and each target's URL, size, SHA-256 and signing status |
| `nightly-mac.yml` | macOS arm64 / x64 ZIPs and blockmaps, with DMGs for initial installation. Keep Developer ID signing, notarization and stapling checks for public builds |
| `nightly.yml` | Windows x64 NSIS installer and blockmap. Retain the signing policy and show signing status |
| `nightly-linux.yml` | Linux x64 AppImage for in-app updates. Package managers handle DEB and RPM with distinct package names |
| `builds/<version>/` | Store each version's installers, platform manifests, checksums, provenance and required license materials together |

Reuse the [platform manifest generator](../../../apps/desktop/scripts/release-metadata.mjs) and keep the SHA-512 required by the updater. All download URLs point to immutable versioned paths. Before installation, check the origin, app identity, platform, architecture, version, size, digest and applicable code signatures. Recheck the channel and withdrawal status of pending downloads before restarting.

### Distribution failures and withdrawals

On older macOS builds, a download can reach 100% and then fail with `ENOTEMPTY` while Electron cleans up the extracted `app.asar` after signature verification. If this prevents an update, quit Nightly and replace only `Ramulus Nightly.app` with a newer signed build from the official Nightly DMG for your Mac. Keep the Nightly profile. Verify the running version in About & Updates.

1. Upload and read back up to three files at a time, starting with the largest. Verify every digest before uploading `manifest.json` last. After all targets pass, conditionally advance a single current-build pointer based on commit and version order. Resolve the fixed download URL and platform manifests through that pointer. A cached older manifest can reference only files from its own build.
2. Leave the pointer untouched if any platform fails, signing is incomplete or an upload is interrupted. If the result of switching the pointer is unknown, reconcile the current version and digests before retrying. Alert separately with the failed platform, version, SHA and run link.
3. Withdraw a bad update and restore the previous verified download. Users already on the affected build receive a fix with a higher number. Keep the last 7 days of builds and always protect the current working build, its recovery predecessor and files referenced by valid manifests.

## Rollout and acceptance

Before wider distribution, test a one-time import with unknown fields, a two-device conflict and opt-out without data loss. Confirm that pairing a Host creates no duplicate schedules. Test the production, Beta and Nightly Web origins with current and previous Hosts, including a capability mismatch, offline startup and a two-tab Web update. Record the Web and Host SHAs separately.

| Stage | Changes and acceptance criteria |
| --- | --- |
| 1 · Shared packaging | Extract the reusable workflow and run an unsigned rehearsal. Compare Stable / Beta filenames, versions, platform manifests and checksum formats. Verify that `host-npm` still skips Desktop and rehearsals create no draft |
| 2 · Internal installs | Build isolated packages from a SHA that passed full regression. Confirm audits alone, reduced matrices, duplicate events and expired evidence cannot trigger distribution. On macOS, Windows and Linux, run both apps, restart, upgrade and uninstall. Check deep links, CLI, ports and databases for interference |
| 3 · Update rehearsal | Install two successive builds through an isolated feed. Cover existing Stable / Beta clients, pause and resume, interrupted connections, bad digests, late jobs, withdrawals, a busy Host and a migrated database unreadable by the older executable. Confirm no effects on official releases, npm or stores |
| 4 · Wider distribution | Enable each destination after maintainers approve its scope and permissions. Standalone Host selects archives for its platform and architecture only from the Nightly manifest. Independent Nightly Desktop Host patches also require a matching `desktopHostProtocol`, archive digest and source SHA. Test Android upgrades with a separate application ID, persistent signing key and increasing `versionCode`. Verify that `nightly.ramulus.app` follows the Nightly manifest on rollout and withdrawal. Keep the production and Beta sites on their existing deployment path, iOS on TestFlight, and npm and SDKs on their existing release cadence |

## Operations and recovery

See the [recovery runbook](nightly-recovery.md) for scheduled checks and failed jobs. Track the latest main revision, full regression, verified packages, distribution, last passing public probes and the installation result on each device separately. Check the current manifest again after withdrawal.

1. **Run an internal rehearsal.** On upstream `main`, select a completed full [Nightly](../../../.github/workflows/nightly.yml) run. In [Nightly Build](../../../.github/workflows/nightly-build.yml), enter its exact `regression_id` and `attempt`. Leave `distribute` off. Download `nightly-verified-<version>` from the successful packaging run. Inspect `provenance.json`, the platform feeds and `SHA256SUMS`. Use isolated test profiles for unsigned artifacts. Missing evidence or a regression older than 14 days requires a fresh full run.
2. **Configure the distribution repository.** Enable immutable releases on `ramulus-ai/nightly` with a `main` branch. Store `NIGHTLY_RELEASE_TOKEN` in the source repository’s protected `nightly-distribution` and `nightly-maintenance` environments. Grant Contents read/write on the distribution repository alone. Restrict both environments to upstream `main` and require maintenance review. Deploy the two read-only [Workers](../../../infra/releases-worker/README.md).
3. **Select signed targets.** macOS uses the existing Developer ID and notarization credentials in `release-signing`. Android and optional Windows signing use `nightly-signing`. Set `NIGHTLY_SIGN_WINDOWS=enabled` to require Windows signing. Enable the standalone archives with `NIGHTLY_STANDALONE=enabled` and the separate [Android build](../../../.github/workflows/nightly-android.yml) with `NIGHTLY_ANDROID=enabled`. Use a persistent Android key and pin its lowercase certificate SHA-256 digest in `ANDROID_NIGHTLY_CERT_SHA256` in the `nightly-signing` environment. The signed desktop installers are the first distribution scope, with Windows unsigned unless configured. Set `NIGHTLY_DISTRIBUTION=enabled` only after the checks above and maintainer approval. It enables scheduled distribution and permits explicit manual distribution. Remove the flag to pause distribution.
4. **Retry the failed stage.** The build number is `100 × run_number + run_attempt` within the Nightly Build workflow. The public index also rejects stale allocations. Keep the workflow identity stable. A new dispatch rebuilds the chosen regression with a new number. For a distribution failure, rerun only the failed distribution job within the 14-day artifact lifetime. It checks the original manifest digest and reuses the exact bytes. A lost response is reconciled against the current index before another switch.
5. **Withdraw or prune.** Use [Nightly Maintenance](../../../.github/workflows/nightly-maintenance.yml) with `withdraw` and the exact current version. It verifies the previous files before switching back. With no predecessor, the page returns to its empty state. The highest published version and revision remain recorded. Ship a higher fix for installed clients. The `prune` operation retries expired file cleanup and also runs after successful scheduled regression when distribution is enabled. It keeps seven days of builds plus the two recovery entries. Unpublished reservations expire after 14 days. Never reset the counter or delete the index during rollback.
