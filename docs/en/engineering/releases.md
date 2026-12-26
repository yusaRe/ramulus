# Releases and app updates

[简体中文](../../zh-CN/engineering/releases.md) · [Documentation](../index.md) · [Verification](verification.md) · [Nightly builds and updates](nightly-builds.md)

Coding agents use [ramulus-release](../../../.agents/skills/ramulus-release/SKILL.md) to separate readiness checks, unsigned rehearsals, Draft candidates, and human-authorized public promotion.

## Unified release architecture

Ramulus organizes delivery into **one core release train**, **two continuous Web tracks**, and **one asynchronous store track**, joined by a single canonical release manifest (`https://releases.ramulus.dev/channels.json`):

| Track | Surfaces | Version / Tag | Workflow | Public promotion gate |
| --- | --- | --- | --- | --- |
| **Core Release Train** | Desktop (macOS/Windows/Linux), 5 native Host archives, 2 Portable Linux Hosts, `ramulus-ai`, and 4 `@ramulus-ai/*` SDKs | Unified `vX.Y.Z` / `vX.Y.Z-beta.N` (Lockstep in `0.x`) | [Release](../../../.github/workflows/release.yml) → [Post-Release](../../../.github/workflows/post-release.yml) | Maintainer reviews GitHub **Draft Release** and clicks **Publish release** |
| **Hosted Web (`ramulus.app`)** | Remote PWA workbench + `beta.ramulus.app` preview | Independent CalVer `YYYY.MM.DD.n` | [CI](../../../.github/workflows/ci.yml) (`web-candidate`) → Cloudflare deployment | Maintainer verifies `beta.ramulus.app` and promotes to `ramulus.app` |
| **Website & Docs (`ramulus.dev`)** | Marketing pages, download page, changelog, 10-locale `docs/site/` | Continuous (reads `channels.json`) | Cloudflare Pages / Workers + deploy hook | Independent docs/site deploy; refreshes automatically after a release |
| **Mobile (iOS / Android)** | Capacitor native iOS (TestFlight / App Store) and Android (APK / Play) | Aligned `X.Y.Z` (no `mobile-v*` tags) | [Release Mobile](../../../.github/workflows/release-mobile.yml) | Maintainer approves `mobile-store` environment |

### Security guardrails

- **No long-lived publishing tokens.** PR and fork CI stay read-only with zero secrets. All 5 public npm packages publish inside GitHub Actions via **OIDC Trusted Publishing** (`npm publish --provenance`). No `NPM_TOKEN` is stored in the repository.
- **Platform-native provenance and rulesets.** GitHub Rulesets protect `main` ([main-ci.json](../../../.github/rulesets/main-ci.json)), `release/*` hotfix branches ([release-branches.json](../../../.github/rulesets/release-branches.json)), and `v*` tags ([release-tags.json](../../../.github/rulesets/release-tags.json)). Keep GitHub **Immutable Releases** and **Secret Scanning + Push Protection** enabled. [Release](../../../.github/workflows/release.yml) generates SLSA build provenance attestations (`actions/attest-build-provenance`) for all installers and archives.
- **Minimal GitHub Environments (3 total):**
  - `release-signing`: holds macOS notarization and optional Windows/Mobile signing secrets (restricted to `main` and `release/*`).
  - `release`: restricted to `v*` tags; bound to npm Trusted Publishing for `post-release.yml`, Cloudflare KV sync credentials (`CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_RELEASES_KV_NAMESPACE_ID`, `CLOUDFLARE_API_TOKEN`), and optional `SITE_DEPLOY_HOOK_URL`. Clicking **Publish release** on the Draft Release is the single human authorization gate.
  - `mobile-store`: requires a human reviewer; holds only App Store Connect upload credentials.
- **Hotfix branches without freezing `main`.** [verifyReleaseCI](../../../scripts/ci/release.mjs) checks that the target commit passed `CI gate` on `main` or `release/*`. New commits landing on `main` while macOS notarization runs do not invalidate an already-verified candidate, and urgent patches can ship from `release/0.x` branches.

For a hosted macOS capacity failure, see [maintainer Mac fallback](verification.md#maintainer-mac-fallback). Check the selected version, SHA and Draft state before dispatch. A full release still requires both native builds and Apple signing.

## Plan and prepare a release

From a clean checkout on `main` or a `release/*` branch with pinned Node and pnpm:

```sh
# Read-only preview (creates no tag, Draft, or release)
pnpm release plan beta
pnpm release plan stable
pnpm release plan stable --scope host-npm

# Dispatch release.yml to build a Draft Release (requests signing when scope=full)
pnpm release prepare beta "Improve reconnect after sleep"
pnpm release prepare stable "Unified release pipeline"
pnpm release prepare stable "Fix Host reconnect" --scope host-npm
```

An explicit unused tag such as `v0.2.0` or `v0.2.0-beta.1` selects a specific version. Prefix the summary with `[important] ` for high-impact updates that surface immediately in-app.

### Release scopes

- **`scope=full` (default for releases):**
  1. `preflight` verifies branch scope, runs full secret-history scan, validates `CI gate` for `HEAD`, picks the version, and validates signing inputs.
  2. `shared-js` builds same-origin Web + Desktop JS once and validates that all 4 pure-JS developer npm packages (`@ramulus-ai/sdk`, `@ramulus-ai/relay`, `@ramulus-ai/plugin-sdk`, `@ramulus-ai/create-plugin`) pack cleanly (without uploading redundant SDK tarballs to GitHub Releases).
  3. `desktop` (macOS arm64/x64, Windows x64, Linux x64) and `host` (macOS arm64/x64, Windows x64, Linux x64/arm64 + 2 Portable Linux archives) build in parallel using pinned tools from [runtime-pins.json](../../../scripts/runtime-pins.json) and reusing the shared Web bundle.
  4. `assemble-draft` packs `ramulus-ai` (dynamically injecting the exact Desktop & Host SHA-256 digests — no checked-in manifest to drift), strips redundant per-file `.sha256` sidecars, generates `latest*.yml` / `beta*.yml`, assembles `channels.json` + consolidated `SHA256SUMS`, signs SLSA build provenance attestations, and creates/updates the **GitHub Draft Release (`vX.Y.Z`)** with a human-first Download Table, explicit signing & first-launch guide, changelog, and a collapsed auto-updater/runtime asset explanation.
- **`scope=host-npm` (fast Host + CLI + SDK patch):**
  Skips Desktop installer packaging and macOS notarization while keeping the same `vX.Y.Z` tag namespace. Builds all 5 native Host archives, 2 Portable Linux bundles, and `ramulus-ai`, declares `desktopHostProtocol` in `channels.json` (which both `releases.ramulus.dev` and the SHA-256-verified GitHub fallback read directly — no per-file `.desktop-v1.sha256` clutter), and preserves the previous `desktop` block in `channels.json` so compatible Desktop clients update their local Host directly without reinstalling a 250 MB installer. The channel needs a previous full Desktop release. The draft carries forward its three feeds, four update packages, three blockmaps and the corresponding Linux driver source after verifying the immutable release and each GitHub SHA-256. This keeps relative links working for existing GitHubProvider clients.
- **`scope=rehearsal` (fast unsigned verification):**
  Runnable on any branch without signing credentials. Uses fast Rust optimization (`opt-level=1`, no LTO) and fast archive compression, exercises native smoke tests, and never creates a Draft Release. Pass `sign_macos=true` or `require_signing=true` on `main`/`release/*` only when explicitly rehearsing Apple/Windows certificates.

For macOS Stable, Beta, Nightly and signed rehearsals, the packaging workflow selects ThinLTO and eight code generation units before restoring the Rust dependency cache. Cargo builds the Computer driver from the pinned commit on each architecture so the embedded revision stays accurate. The native license audit overlaps the driver build, and pinned uv and ripgrep staging overlap their independent download or source-build work. Check the Desktop job summary for the build time, size before signing and exact cache match. Host archives and the final release bundle skip recompression during Actions upload. ZIP and DMG archive inspection runs concurrently with independent temporary extraction and mount points, while preserving signature, notarization, Gatekeeper and Finder-layout checks. Installer compression and signing checks are unchanged.

### Direct frontend patches

Use [Direct frontend patch](../../../.github/workflows/frontend-patch.yml) for changes confined to the Workbench renderer on directly distributed Desktop installations and Android APKs. Each target has its own entry point and bundle. The same source commit can supply both. A UI fix can change HTML, JS modules, CSS, fonts, images and WebAssembly. Native plugins, Electron main and preload, Host logic, new OS permissions, native resources and data migrations require the corresponding product release. Keep all storage writes backward compatible with the embedded frontend.

**Provision before shipping the shell.** Pin separate ECDSA P-256 public keys as base64 DER SPKI for Stable, Beta and Nightly in [frontend-keys.json](../../../infra/releases-worker/frontend-keys.json). Blank entries disable this feature. Deploy the [Worker](../../../infra/releases-worker/README.md) and configure protected GitHub environments `frontend-stable`, `frontend-beta` and `frontend-nightly` with required human reviewers, only upstream `main`, a distinct PEM `FRONTEND_SIGNING_KEY` per channel and the three Cloudflare KV secrets. Treat these keys like code-signing credentials. Never reuse the settings-policy key. The signed renderer can use the shipping shell's privileged bridge. Review its source, dependencies and compatibility with the exact installed version. Key rotation needs a trusted shell update.

**Rehearse first.** Select a source revision on upstream `main` with a passing CI gate. Dispatch with publication off. Select `desktop` or `android`, the channel and the installed version including the prerelease suffix, without a leading `v`. Sequence starts at 1 independently for each target, channel and installed version. Increase it for every promotion, correction or withdrawal. Start with a small percentage. Check the workflow summary and test the candidate against the installed shell. Use the environment approval step only for an explicitly requested publication.

For a local preview with an existing production build, use the exact original renderer directory as an optional base. Omit `--base` for a complete snapshot. The command never signs or uploads.

```sh
node scripts/frontend-patch.mjs plan --target desktop --channel stable --shell 1.2.3 \
  --sequence 1 --percent 5 --commit "$(git rev-parse HEAD)" \
  --dir apps/desktop/out/renderer --base /path/to/original/renderer
```

The optional workflow `base` is the full commit of the original native release. The build job reconstructs that client and reuses files with identical paths and SHA-256 hashes. A different compiler, platform or packaging option can change the output. Prefer a full snapshot if parity is uncertain. Every patch is cumulative against the embedded files, so users may skip any number of earlier updates. Each gzip archive contains a four-byte big-endian index length, a UTF-8 JSON array of file rows (path, byte count, SHA-256, reuse flag) and the changed files in order. Limits are 2,048 entries, 1 MiB of index, 24 MiB per file or compressed package and 96 MiB expanded. The release signer checks the reviewed proposal and reads back the immutable archive before switching the signed pointer.

**Recovery.** Clients stage in the background and check the signed pointer again after download. A cold launch verifies the cached files and starts a trial. If the Workbench fails to mount within 30 seconds or the process exits before confirming the trial, the client returns to its embedded interface and skips that revision. A confirmed patch works offline. The seven-day signature window limits new staging and first activation. Keep the current offer fresh with a higher sequence for later installations. To withdraw, request `restore` with a higher sequence and no base. It takes effect after a successful poll and the next cold launch. A policy pause or an offline device cannot recall code already running. If publication status is unknown, inspect the current pointer before retrying.

### Signed release policy

Participating app updates, managed Host patches and selected Workbench gestures use an independent, optional [policy](../../../infra/releases-worker/policy-v1.json). Existing clients ignore it. The [schema and evaluator](../../../packages/core/src/release-policy.ts) accept only known settings. A policy cannot provide code, URLs, permissions or command arguments.

**Provision once.** The publisher, clients and supervisors verify signatures with the same reviewed ECDSA P-256 key in `RELEASE_POLICY_PUBLIC_KEY` (base64 DER SPKI). Before shipping a build that depends on this key, verify the public policy signature and expiry and confirm that renewal is scheduled. Keep the PEM private key exclusively in the protected `release-policy` GitHub environment as `RELEASE_POLICY_PRIVATE_KEY`. Restrict that environment to reviewed `main` revisions, require maintainer approval and configure the three Cloudflare KV secrets used by post-release distribution. Deploy the [Worker route](../../../infra/releases-worker/README.md) through the existing infrastructure review. Without a pin, clients skip polling and Desktop hides the download switch. A new signing identity needs a new trusted client build. Use a new versioned endpoint and cache key for an incompatible schema or key rotation.

**Check and renew.** The [Release policy workflow](../../../.github/workflows/release-policy.yml) checks the live signature and expiry every six hours on upstream `main`. Run `node scripts/release-policy.mjs check` locally or dispatch `check` for a read-only report. With the seven-day TTL, a renewal requests approval during the last 72 hours. Shorter policies use half their lifetime if that is less than 72 hours. For short experiments whose renewal window is under six hours, check and renew manually. The schedule skips duplicate requests while approval is pending. Review the expiry in the run summary and approve only if every rule should remain active. A scheduled check cannot approve a deployment.

Choose `renew` to request early renewal. Before signing, the protected job checks the exact approved payload against the signed KV value. It requires a still-valid policy matching the reviewed TTL, ordered rules, rollout targets, pauses and disabled features. The signer increments the **live** revision and refreshes the issue time. Renewal leaves the file in Git unchanged. A mismatch, an expired policy or a missing policy stops renewal. For recovery, review the last live revision and use an explicit publication with a higher revision. Cancel a pending renewal before an urgent policy change.

**Publish a change.** Edit the policy in a PR. Use revision 1 for the first publication. For every change or rollback choose a revision higher than the latest signed revision, which may be ahead of Git after renewals. Validate with `node scripts/release-policy.mjs` and `node --test scripts/release-policy.test.mjs`. After merge, a maintainer can dispatch `publish` from `main`. Both publication modes require the same environment approval and write only `policy-v1.json`. The workflow verifies the new public payload after propagation and retries reads only. If the result is unknown, check KV and the public endpoint before retrying.

Rules run in order. Each matching rule changes only the fields it sets. Optional `platforms`, `channels`, exact installed `versions` and integer `percent` filters must all match. A local percentile remains stable as rollout increases. The final `disabled` list overrides every rule. For example, these rules suspend the detail back gesture on iOS Stable, then restore it for 5% with a threshold of 40% of the screen width.

```json
{
  "schema": 1,
  "revision": 2,
  "ttlHours": 24,
  "rules": [
    { "platforms": ["ios"], "channels": ["stable"], "mobileSwipeBack": false },
    { "platforms": ["ios"], "channels": ["stable"], "percent": 5, "mobileSwipeBack": true, "swipeBackPercent": 40 }
  ],
  "disabled": []
}
```

- Workbench uses `ios` (including iPadOS), `android` or `web` (official hosted origins). Visible clients check every five minutes and on resume or reconnect after a one-minute cooldown. The latest verified policy survives offline until expiry. The next gesture samples the settings. The built-in defaults enable back navigation at 36% and allow thresholds from 25% to 60%.
- For a released Stable or Beta Host fix, use a rule with `hostPatch.version` and `hostPatch.sha256`, an array of the approved platform archive digests from the current `channels.json`. Target `darwin`, `win32` or `linux` and the running Host version and channel. Only higher patches within the same major, minor and Stable or Beta line qualify. Keep the existing release and signing checks. Start with a small cohort before increasing the percentage. New installations default to automatic downloads. Older profiles retain their preferences. Releases marked `[important]` require user action.
- For Nightly, use the upstream `main` commit that passed full [Nightly regression](nightly-builds.md#which-commits-qualify). The normal Nightly packaging job must publish standalone archives with `NIGHTLY_STANDALONE=enabled`. In the [current manifest](https://releases.ramulus.dev/nightly/manifest.json), check `standalone`, `sha` and `desktopHostProtocol`. Set the rule's `channels` to exactly `["nightly"]`, copy the full target version including `-nightly.N` to `hostPatch.version` and copy only the approved native Host `.tgz` digests to `hostPatch.sha256`. Optional `versions` limits the installed source versions. The target must be newer within the same major and minor line, with a higher build sequence. The supervisor matches the packaged commit to the manifest and rechecks publication before activation. Publishing a newer Nightly retires the old offer. This path never reads Stable or Beta archives.
- To stop automatic distribution, publish a higher revision with `"disabled": ["hostPatch"]`. Use `mobileSwipeBack` for a global gesture stop. Allow for polling and KV propagation. Policies expire after 1–720 hours. Expiry restores built-in gesture behavior and stops new automatic patch authorization. Manual updates remain available. A stop does not revert completed installations. Use the [Host recovery procedure](../architecture/host-continuity.md#independent-host-updates) or publish a newer fix.

### Roll out a fix across clients

Choose the normal build for the code that changed. Use a full release for Desktop (including its Workbench), a Host archive for a managed service or same-origin Web, a hosted Web deployment for the remote PWA, and the mobile build and distribution jobs for native apps. A shared Workbench change needs every affected client build. Jobs can share the same source commit but their version numbers may differ. Keep the approved files immutable.

Generate a proposed policy from a reviewed release snapshot. The following commands write JSON to standard output. Use a separate output file, review the diff against the checked-in policy and keep existing stops and audience restrictions where appropriate. Use the next policy revision. For the first publication use 1.

```sh
node scripts/release-policy.mjs plan --channel stable --manifest channels.json --web-worker sw.js --percent 10 --revision 1
node scripts/release-policy.mjs plan --channel nightly --manifest manifest.json --percent 10 --revision 2 --prefetch
```

The planner reads the repo policy each time. Apply one proposal before preparing another. It targets all available components in the selected feed, including any carried-forward releases. Review the component versions and remove unintended changes before signing. For Stable or Beta, pass the deployed hosted worker for that origin to include its independent CalVer and commit. Nightly gets its Web commit and native archive list from its manifest. Only enable `--prefetch` for a direct Nightly APK.

- Each `rollouts` row pins one component and channel to an exact destination. `percent` is an integer from 0 to 100. Optional `versions` and `platforms` filter the current installation. Percentiles are local to each installation or Web origin. Cohorts on different devices are independent. Missing rows leave normal offers eligible under a valid policy. To stop a rollout set its percentage to zero or add the component to `paused`. Removing a row lifts its restrictions.
- Use `"paused": ["desktop", "web", "android", "ios", "cli", "host"]` to suspend all participating update paths. Host rules accept `scope` values `desktop` (default), `standalone` and `all`. A pause stops new offers or handoffs. It cannot remove installed code, cancel a store rollout or recall a worker already waiting to activate when old tabs close.
- Keyed clients need a fresh signed policy for update checks and handoffs. Publish the Worker and first policy before shipping the key. Renew before expiry. An unavailable, expired or invalid policy can delay updates. Unkeyed clients retain their existing updaters. Manual installers, a browser's first visit and direct registry access are separate distribution paths.
- Desktop keeps the platform updater and verifies the exact archive before installation. The PWA checks before caching a replacement shell and again on an explicit refresh. Store controls determine native installation. Android Nightly can prefetch without opening the installer. The global CLI still requires `ramulus-ai update --install`.
- The SDK, Relay, plugin SDK and plugin generator keep their npm publishing workflow. Consumers upgrade pinned dependencies and deploy their services through their own package manager and deployment controls. A client policy cannot edit a project's lockfile, replace a running server or distribute executable scripts.

## Publish and verify (single human gate)

1. Open the Draft Release URL reported in the `assemble-draft` step summary.
2. Inspect the changelog (editable before publication), platform signing notes, and attached artifacts. Optionally download and smoke-test the signed macOS DMG/ZIP, Windows installer, or Linux packages.
3. Click **Publish release** on GitHub.
   - GitHub seals the release as **immutable** and creates the official `vX.Y.Z` tag.
   - [Post-Release Distribution](../../../.github/workflows/post-release.yml) runs automatically under the `release` environment (checking out the exact immutable tag `refs/tags/vX.Y.Z`):
     1. Verifies the immutable release and `ramulus-ai-<ver>.tgz` SHA-256, packs the 4 pure-JS developer SDKs directly from the immutable tag, and publishes all 5 public npm packages via OIDC (`npm publish --provenance --tag latest|beta`, idempotently skipping any already-published version).
     2. Serializes distribution across tags, reads the current Cloudflare KV index and merges only the published channel. An older tag cannot replace a newer one. The merge preserves newer components and the other channel. The Worker derives public feeds from `channels.json`. Separate KV writes and cache propagation can take time.
     3. Checks the five npm versions, dist-tags and provenance in parallel with the configured channel and download probes. Both results appear in the summary. Either failure fails distribution. When Cloudflare is unconfigured, the summary marks that check as skipped.

## Cloudflare distribution (`releases.ramulus.dev`) and website (`ramulus.dev`)

- **`releases.ramulus.dev`** runs the lightweight Worker in [infra/releases-worker/](../../../infra/releases-worker/README.md):
  - `GET /channels.json`, `/stable.json`, `/beta.json` — canonical release metadata (60s edge cache, CORS enabled, backed by Cloudflare KV with automatic GitHub Releases fallback).
  - `GET /download/{stable|beta}/{target}` — `302` redirect to the exact versioned asset (`mac-arm64`, `mac-x64`, `win-x64`, `linux-appimage`, `linux-deb`, `linux-rpm`, `linux-driver-source`, `portable-linux-x64`, `portable-linux-arm64`, `android-apk`, `ios-testflight`).
  - `GET /download/{stable|beta}/{target}.sha256` — returns `200 text/plain` (`<sha256>  <filename>`) synthesized directly from `channels.json`.
  - `GET /install.ps1[?channel=stable|beta]` — serves an auditable PowerShell installer that downloads the Windows installer from `channels.json`, verifies exact byte size and SHA-256 via `Get-FileHash`, and launches the per-user NSIS installer without browser Mark-of-the-Web prompts.
  - `GET /v{version}/{filename}` — `302`-redirects to GitHub Releases today (and streams directly from an optional `RELEASES_R2` bucket later with zero client changes).
- **`ramulus.dev`** defaults to the localized Stable download page. Beta and Nightly have separate pages. The site pins each component to its own validated version. When a channel has no APK, the mobile section links to the Web app. The ten quick starts sync from `docs/site/`.
- When attaching an APK or TestFlight link, use the matching draft manifests. Regenerate and attest `channels.json` and `SHA256SUMS` even if only the TestFlight link changed.
- [Public download health](../../../.github/workflows/release-health.yml) checks both channels every eight hours. After distribution, run `node scripts/release-probe.mjs <tag>` for the published channel. The probe checks redirects, checksum text, platform feeds, and a one-byte range on each package.

## Desktop updater and signing

- **macOS (both `beta` and `stable`):** Every `scope=full` release always signs with Apple Developer ID, notarizes with Apple, and staples both the `.app` (inside `.zip` and `.dmg`) and the `.dmg`, then verifies Developer ID, team, Gatekeeper (`spctl`), `syspolicy_check distribution`, Swift `/usr/lib/swift` RPATH, and Finder layout. Both `.dmg` (human install) and `.zip`+`.blockmap` (required by Squirrel.Mac for in-app delta auto-updates) are published.
- **Windows:** Leave all three Windows settings (`WIN_CSC_LINK`, `WIN_CSC_KEY_PASSWORD`, `WIN_SIGNER_SHA256`) unset to ship an unsigned installer; configure all three to sign and verify both the NSIS installer and `win-unpacked/Ramulus.exe`. Partial configuration fails preflight. Unsigned Windows installers still keep user friction minimal: `requestedExecutionLevel: asInvoker` + `perMachine: false` installs per-user into `%LOCALAPPDATA%\Programs\Ramulus` with no admin UAC prompt, `irm https://releases.ramulus.dev/install.ps1 | iex` (or `npx --yes --ignore-scripts ramulus-ai app`) verifies SHA-256 without browser Mark-of-the-Web SmartScreen walls, and all subsequent in-app updates via `electron-updater` install silently.
- **Manifests & reminders:**

| Platform | Stable | Beta | In-app delivery |
| --- | --- | --- | --- |
| macOS | `latest-mac.yml` | `beta-mac.yml` | Both ZIP architectures in one manifest; DMGs for manual installation |
| Windows | `latest.yml` | `beta.yml` | x64 EXE |
| Linux | `latest-linux.yml` | `beta-linux.yml` | x64 AppImage; DEB and RPM for package managers |

The [Desktop updater](../../../apps/desktop/src/main/updater.ts) uses the Desktop version in the channel index. It pins the GitHub feed to that version and checks both digests and platform signing policy before installation. Stable checks after 30 seconds and every two hours. Beta checks after 20 seconds and every hour. Both retry after five minutes. [Nightly](nightly-builds.md) checks after 10 seconds and every 15 minutes thereafter. Notify me mode shows offers immediately. Manual checks leave downloads to the user. [UpdateNotice.tsx](../../../packages/workbench-ui/src/shell/UpdateNotice.tsx) protects unsaved file edits. For independent local Host updates without reinstalling Desktop, see [Independent Host updates](../architecture/host-continuity.md#independent-host-updates).

## Hosted Web

The hosted PWA (`ramulus.app` & `beta.ramulus.app`) ships on its own continuous cadence (`YYYY.MM.DD.n`), decoupled from Desktop/npm tags:

1. [CI](../../../.github/workflows/ci.yml) builds the remote Web bundle (`VITE_RAMULUS_WEB_MODE=remote`) with neutral build metadata and validates bilingual notes under `apps/web/changes/*.json` via [web.mjs](../../../scripts/ci/web.mjs). Only upstream `main` pushes retain `web-candidate-<attempt>` (zero credentials in CI).
2. The private Cloudflare deployment pipeline deploys `main` automatically to **`https://beta.ramulus.app`** (and PR previews as configured) so maintainers can verify pairing, two-tab upgrades, and offline startup on real phones, tablets, and desktops.
3. Promoting to **`https://ramulus.app`** assigns the next UTC CalVer (`YYYY.MM.DD.n`), embeds accumulated notes into `index.html` and `sw.js`, retains displaced hashed `/assets/*` chunks for at least 7 days, and switches `index.html` and `sw.js` atomically. Rollback switches back to the previous frozen `(index.html, sw.js)` pair in seconds.

### Write Web notes

For a visible `ramulus.app` change, add one file under `apps/web/changes/<slug>.json` (`level`: `"quiet" | "feature" | "important"`, single-line `en` and `zh-CN` up to 160 UTF-16 code units). Keep the file until promoted. Unpublished entries accumulate across `main` pushes and the highest level wins.

## Mobile (iOS & Android)

[Release Mobile](../../../.github/workflows/release-mobile.yml) is an asynchronous store track triggered via `workflow_dispatch` on `main` or `release/*` with the unified `version` (e.g., `0.2.0` or `0.2.0-beta.1`; no separate `mobile-v*` tags).
- Signed Android builds set `ANDROID_VERSION_NAME` from `version` and verify embedded notices in APK/AAB.
- Signed iOS builds stamp `MARKETING_VERSION` from the numeric base of `version` and require `upload_testflight=true` plus human approval on the `mobile-store` environment to upload the verified IPA to App Store Connect. See [apps/mobile/README.md](../../../apps/mobile/README.md).

## Distribution notices and pinned runtimes

Run `pnpm check:licenses`, `pnpm computer:check-licenses`, and `node --test scripts/distribution-notices.test.mjs`.
- Pinned `uv` and `ripgrep` versions and SHA-256 digests for all 5 platforms live in one single file: [scripts/runtime-pins.json](../../../scripts/runtime-pins.json), consumed by [stage-release-runtimes.sh](../../../scripts/stage-release-runtimes.sh) and [distribution-notices.mjs](../../../scripts/distribution-notices.mjs). When bumping a version, update `runtime-pins.json` and the matching license texts under `scripts/licenses/`.
- Keep `Ramulus-computer-source.tar.gz` alongside Linux installers on every release mirror so users can rebuild `ramulus-computer` with a modified `wayland-protocols-plasma` crate (LGPL 2.1) and override via `RAMULUS_COMPUTER_BIN`.

## Recovery and compatibility

For a failed manual Release on `main` or `release/*`, [Mac capacity recovery](../../../.github/workflows/release-recovery.yml) checks the original preflight, exact attempt and latest request on that branch. It retries failed jobs in the same run only when every failure was a native Mac packaging job that GitHub explicitly reports it could not assign. The job must have no runner and no steps, and Draft assembly must have been skipped. The limit is four total attempts. Completed packages, signing checks and environment approvals stay with the original request.

For Release Mobile the same limit applies only to the iOS build when the initial job confirms that neither TestFlight nor Draft attachment was requested. Investigate signing errors, mixed failures, ambiguous cancellations and exhausted retries manually. The recovery workflow cannot promote a Draft, retry post-release distribution or authorize a store upload.

- **Defect caught in Draft Release:** Fix on the branch and re-run `release.yml` — it replaces the unpublished Draft cleanly without burning a tag.
- **Interrupted `post-release.yml`:** Check both channels and their component versions first. Dispatch from a protected release ref that includes channel merging, passing the affected published tag as the `tag` input. For example, use `gh workflow run post-release.yml --ref main -f tag=vX.Y.Z` if the release environment permits `main`. Package sources stay pinned to the published tag. Rerunning a historical workflow can overwrite the entire index.
- **Faulty public release:** Never delete or move a published `v*` tag. Cut a higher patch version (`vX.Y.(Z+1)`) from `main` or a `release/*` hotfix branch (use `scope=host-npm` if only Host/CLI/SDK needs a quick fix).
- **Pre-unification installs (`0.1.0-beta.4` npm / `0.1.0` Desktop):** Existing Desktop `0.1.0` updates via `latest*.yml` attached to the GitHub Release; existing `0.1.0-beta.4` npm installations upgrade once via `npx --yes --ignore-scripts ramulus-ai` or `npm i -g --ignore-scripts ramulus-ai@latest`, after which all updates use `channels.json` and unified `v*` releases.
