# Remote access and trusted devices

[简体中文](../../zh-CN/architecture/remote-device-access.md) · [Documentation](../index.md) · [Clients](clients.md) · [Host maintenance and recovery](host-continuity.md) · [Device pairing](../../site/en/guides/multi-host-and-relay.md)

**Implementation guide · 2026-12-26**  The table below lists the operations implemented in this tree. The review that follows describes the original behavior at `ea51ea71` and the alternatives considered. Candidate route counts are separate from the operations actually granted.

## Using a tablet

Open Library → Skills on the tablet. Built-ins, authorized entries, search and available effective previews can load independently. Counts cover available data. Plugin and connector counts stay blank when unavailable. Ordinary devices can view defaults and retain their existing conversation choices. Choose **View access** for the settings path on the relevant Host. A connection failure can be checked again. A permission denial does not trigger an automatic retry.

On that Host, open Settings → Device pairing → Authorized devices and edit the device. Check the device name and grant ID, enable the relevant trusted management options and save. The device needs `full` scope with `admin` and `operate`. Presets, same-account sign-in, changing networks, direct connections and Relay confer no automatic trust. Each Host decides independently. Only a local manager sees editable options in the device list.

| Owner selection | What the device can do | Conditions |
| --- | --- | --- |
| Inventory and markets | See filtered names, executors, management state, plugin versions, sync conflicts, MCP health and connector status. Search catalogs | Excludes file contents, complete paths, accounts and credentials. Visible names can still be private |
| Defaults and groups | Review and edit built-in policy or organize up to 128 visible skills by revision | Changing defaults requires user verification when external sync includes built-ins. Saving does not start a full sync |
| Installs and plugins | Select a skill or plugin from a GitHub `owner/repo` and install the reviewed commit. Enable or disable plugins without hooks | Requires an enrolled passkey and user verification. No overwriting existing installs or using local paths. Select the target Agent for a plugin |
| Workspace instructions | Review workspace, Agent, filename, size changes and version. Update the managed block of a selected file or address supported instruction conflicts | Confirm each file after verification. Existing files require a backup. Review again if the file or source changes |
| History index | Rebuild the index once on one Host | Requires user verification. Select a target first when multiple Hosts are enabled. Search remains independent |

### Enrollment and use

1. Open **Manage this Host** in a secure browser with WebAuthn support and register a passkey. The Host checks origin, relying party, challenge and user verification. Mobile app unlock alone cannot satisfy this check. Use HTTPS or `http://localhost` during development. Complete sensitive operations on the Host if the browser lacks support.
2. Open the device editor on the Host and refresh if needed. Check the origin and enter the **eight digits shown on the device**. Approve only while in control of both devices. Approval expires within five minutes. A mismatch requires fresh enrollment. The owner can deny or mute for an hour.
3. A preview lasts up to two minutes. Review the target and change before each confirmation. Sensitive actions use passkey verification. For 2–12 selected instruction conflicts the first verification can cover that specific list for up to fifteen minutes. Confirm each file separately. Each index can be used once. Ending, expiration, revocation and restart invalidate a temporary authorization.
4. If a response is lost, look up the receipt using the original operation ID and file index. Only a confirmed receipt establishes success. Inspect the Host and backups when the outcome remains unknown. Avoid replaying the operation. Revocation prevents the next write. Earlier external effects may require manual recovery.

### Enforcement, revocation and compatibility

The [shared contract](../../../packages/core/src/device-management.ts) stores optional `management` in an existing device grant. An absent field means unsupported on this endpoint. A null value indicates support without active trust. The five existing capabilities, maintenance consent and database schema are unchanged. Losing prerequisites clears trust. Restoring them requires a new opt-in. The client clears relevant views on disconnect, target change, backgrounding and expiry. The Host rechecks the grant, Host, data epoch, revision, expiry and session. Token rotation requires a new preview.

The [Host authorization service](../../../apps/host/src/connections/device-management.ts) shares one temporary state per device across direct and Relay access. Devices use `POST /api/host/device-session/management` for bounded operations. Owners review locally via `POST /api/host/devices/:id/management`. Registration and preview requests share a limit of twelve per device per minute. All 64 original routes retain their checks. Agents, Companions, peer Hosts, remote browser sessions and other paired devices do not inherit this authority.

A device can drop its own trust. The owner can end the active task, forget a passkey, change permissions or revoke the whole device. The Host vault retains up to 128 records per device with operation ID, revision, time, action, redacted marker and outcome. Older receipts can be evicted. Audit records exclude codes, private key material and content. Starting the Host with `RAMULUS_DEVICE_MANAGEMENT=0` disables these endpoints and clears temporary permissions in memory. Pairings, durable grants and audit history remain. Revoke an individual grant for permanent removal.

**Boundaries**. This feature grants no remote authority to trust another device, run hooks, export plaintext secrets, authorize accounts, read arbitrary files, trigger full sync, restore backups or modify safeguards. Passkeys may sync across devices. Existing terminal or screen control can compromise independent owner review. Approve only on a trusted Host. Check terminals, running jobs and automation after device loss.

## Behavior before the change and supporting evidence

### Why the full preset still encounters restrictions

The [device model](../../../packages/core/src/model.ts) separates resource scope from capabilities. With `full` scope, “My Device · Full” in the [pairing wizard](../../../packages/workbench-ui/src/settings/host/HostConnections.tsx) selects `read`, `operate`, `computer`, `admin` and `dispatch`. All-workspace and selected-workspace scopes exclude `admin`. A [verified same-account device](../../../apps/host/src/connections/devices.ts) can also obtain these five capabilities. Both paths leave the separate `hostMaintenance` permission off.

In the [Host router](../../../apps/host/src/server.ts), `requireOperator` rejects requests carrying a device grant regardless of its capabilities. “Local” here refers to the request identity. Joining the same Wi-Fi network or changing between direct and Relay routes preserves that identity. Paired same-origin browser sessions follow a separate verification path, with step-up checks for some management actions. A web client on a tablet can also use device credentials. The platform alone cannot determine authority.

The screenshot corresponds to the following path.

- [Sidebar counts](../../../packages/workbench-ui/src/destinations/library/counts.ts) and the [unmanaged resource summary](../../../packages/workbench-ui/src/destinations/library/bring-in.ts) share an inventory. With multiple Hosts, the [SDK](../../../packages/client/src/host-directory.ts) routes inventory requests to the active primary Host. The [inventory endpoint](../../../packages/core/src/events.ts) `GET /api/library/native-inventory` returns `403 forbidden` for a paired device. The built-in catalog uses a separate `/api/skills` request.
- [Error classification](../../../packages/workbench-ui/src/errors.ts) already marks permission errors as non-retryable. The [resource hook](../../../packages/workbench-ui/src/model/use-host-resource.ts) reduces the error to a string. In one empty-list branch the [Skills view](../../../packages/workbench-ui/src/destinations/LibraryViews.tsx) offers Retry whenever it receives that string. Changing the English error alone would leave the unnecessary request.
- The same views also read plugins, connectors and sync status. Cover shared subscriptions, manual refresh and revalidation after invalidation. Removing the banner alone would leave repeated denials and inaccurate counts.

### Related surfaces and patterns worth keeping

The table follows reachable code paths. A risk has a trigger in source and still needs device reproduction. A reference identifies an existing pattern worth preserving.

| Surface and evidence | Behavior or risk | Recommendation |
| --- | --- | --- |
| Skills, MCP and other [resource lists](../../../packages/workbench-ui/src/destinations/LibraryViews.tsx) | Observed on Skills. A shared empty state can offer Retry after an inventory failure | Handle each source separately. Keep valid rows and accurate counts when optional data is unavailable |
| [External use settings](../../../packages/workbench-ui/src/destinations/library/NativeSyncModal.tsx) and [project sync](../../../packages/workbench-ui/src/destinations/library/ProjectSyncSection.tsx) | Risk. A failed status read can offer Retry or disappear in filtered views | Decide read, preview and apply independently. Require a valid preview for writes and preserve readable managed snapshots |
| [Plugins](../../../packages/workbench-ui/src/destinations/library/PluginsSection.tsx), [Market](../../../packages/workbench-ui/src/destinations/library/MarketView.tsx) and connectors | Risk. Missing data can become an empty array. Failed market reads can offer Retry | Omit unknown counts. Separate browsing, account connection, source inspection and installation |
| [Built-in switches](../../../packages/workbench-ui/src/destinations/library/SkillsSection.tsx), [conversation picker](../../../packages/workbench-ui/src/workbench/BuiltinSkillsPicker.tsx) and [bulk editing](../../../packages/workbench-ui/src/destinations/library/BulkSelection.tsx) | Risk. Editing one resource, setting global defaults and editing metadata in bulk have different permissions | Check the specific action before submitting. Show allowed and skipped items with reasons. Never turn a denied batch into automatic individual writes |
| [History sources](../../../packages/workbench-ui/src/destinations/history/HistorySidebar.tsx) | Risk. The menu disables rebuild while busy. Both the [route](../../../apps/host/src/history-routes.ts) and the [service](../../../apps/host/src/application/history/service.ts) restrict rebuilding | Preserve search and status. In All Hosts identify the rebuild target first and explain any restriction |
| [Plans](../../../apps/host/src/application/scheduling/scheduler.ts), [Companions](../../../apps/host/src/application/companion/registry.ts) and [Computer](../../../apps/host/src/computer/coordinator.ts) | Boundary. Resuming a held run also checks its submitter. Deleting a Companion differs from deleting files. Screen control does not imply safety administration | Explain “Continue on the submitting device”, “Keep files” or “Change safety settings on the Host”. Elevation cannot resolve every restriction |
| [Data settings](../../../packages/workbench-ui/src/settings/DataPage.tsx) and [Video Studio](../../../packages/workbench-ui/src/studio/StudioDialog.tsx) | Reference. Remote-only data settings already explain the restriction, and Studio checks workspace ownership | Keep explanations near the action. Check the actual target Host in mixed sessions, ideally before file selection |
| [Resource reader](../../../packages/workbench-ui/src/destinations/library/ResourceReader.tsx), [software and accounts](../../../packages/workbench-ui/src/settings/agents/use-agent-software.ts) and [Host maintenance](../../../packages/workbench-ui/src/settings/host/use-maintenance.ts) | Reference. Read-only snapshots, admin checks and separate handling for old versions and missing permissions already exist | Share the source of permission decisions while preserving these capabilities and recovery paths |

### Scale of the restriction

Count distinct method and path templates in the reviewed `server.ts` whose Library or workspace configuration handlers call `requireOperator(c)` at entry. There are **64 routes**, including 62 under `/api/library/` and 2 workspace `agent-files/write-block` routes for preview and write. Exclude backups, other middleware and commands. This measures the review surface. It cannot tell us the request count on page load or the number of user-visible failures.

| Group | GET | Other methods | Proposed split¹ | Decisions to separate first |
| --- | ---: | ---: | ---: | --- |
| Native sync and inventory | 2 | 8 | 2 / 8 / 0 | Summary, handover, conflict resolution, recovery |
| Global files, instruction set preview and workspace writes | 3 | 4 | 0 / 4 / 3 | Redacted preview, original text, writes |
| MCP | 6 | 6 | 4 / 3 / 5 | Market, health, router connection details, account operations |
| Connectors | 1 | 5 | 1 / 0 / 5 | Status, authorization, disconnection |
| Skills | 5 | 6 | 4 / 7 / 0 | Browse, file contents, install, edit and delete |
| Project configuration | 2 | 3 | 1 / 3 / 1 | Status, export, apply |
| Plugins | 2 | 5 | 2 / 5 / 0 | Catalog, probe, install, enable and disable |
| Packages and Hooks | 0 | 6 | 0 / 2 / 4 | Import, export, install and test execution |
| **Total** | **21** | **43** | **14 / 32 / 18** | 39 POST, 2 PUT, 2 DELETE |

¹ The proposed split counts summary or catalog access after enrollment / candidates for temporary verification / separate restrictions retained initially. For both candidate groups, review fields, targets and effects individually before exposing any response.

A GET can return file contents or connection details. A POST can provide only a preview. Classify each by the data returned and possible effects. Both [device command scope](../../../apps/host/src/connections/scope.ts) and the [application layer](../../../apps/host/src/application/commands.ts) also restrict `library.settings.update`, `library.switchInstructionSet`, `library.setOffHere` and `library.editBatch`. Devices with `operate` can still manage some non-Hook entries according to visibility and type. See the [connectivity tests](../../../apps/host/src/connections/connectivity.test.ts) for positive and negative examples.

## Interaction rules for every page

| Host decision or state | User experience | Client behavior |
| --- | --- | --- |
| Undetermined | Show known available content first | Defer sensitive reads and writes. Unknown grants imply neither permission nor an empty result |
| Readable with restricted editing | Show the value with one explanation nearby | Keep search, copy and previews. Avoid repeating locks on every row |
| Eligible to request or unlock | “Ask owner” or “Verify to continue” | Start only on intent. Allow leaving and cancelling while pending. Explain denial and expiry |
| Host action required or unsupported version | “Open Device pairing on Study Mac” or “This Host version lacks support” | Give a precise path or version explanation. Remove dead controls while keeping an explanation accessible |
| Expiry, revocation or scope change | “Reconnect”, “Pair again” or “View current permissions” | Recheck identity first. Stop reads and purge data on loss of access. Never automatically ask for a new grant |
| Offline, timeout, rate limit or temporary service failure | Eligible cache, a stale indicator and Retry when useful | Back off only for recoverable reads and respect the server delay. Show one notice per problem on a page |
| Unknown write outcome or stale preview | “Check result” or “Preview again” | Look up the receipt with the original command ID or query operation status. Reconfirm changed inputs or versions |

Explanations must work with touch and keyboard without requiring hover. Use a bottom action sheet on phones and a detail sheet on tablets and desktops. Reuse the wizard for multistep authorization and confirm destructive actions separately. Return focus to the initiating control. Localize by semantic key, keeping raw errors and diagnostic IDs in details.

## Giving personal devices broad day-to-day access

### Alternatives

| Approach | Can the owner work away from the computer? | Effect on existing grants | Decision |
| --- | --- | --- | --- |
| Expand existing `full + admin` | Most convenient | Silently expands paired and same-account grants. Hard to withdraw only the new privileges | Reject |
| Approve every action at the Host | Requires someone at the computer | Easy to control, disruptive and often impossible when away | Reserve for initial trust and a few exceptions |
| Trust each device and temporarily unlock sensitive tasks | Routine work is direct. Sensitive tasks can use verification on the device | Existing grants stay unchanged. Trust can be removed separately | **Recommend** |

**Rename “My Device · Full” to “My Device”** and show actual permissions and exceptions in the pairing review. Retain the View only, Collaborate and Custom presets and existing scopes. After pairing, the owner explicitly opts in under Settings → Device pairing → Authorized devices → This device → Trusted management. Use separate language for file scope, operational capabilities and device trust.

## Rollout and acceptance

Use these criteria for release acceptance. Automated tests cover only part of the matrix.

| Phase | Scope | Pass criteria |
| --- | --- | --- |
| P0 · Existing experience | Shared reads, counts, empty states, error handling, buttons and menus. Start with Skills, MCP, plugins, Market, sync and History | 0 known-denied background requests, 0 Retry controls on permission failures and no per-item permission requests. Measure requests and time to first usable content on cold starts and warm navigation. Recover from timeouts and preserve genuine empty states |
| P1 · Trusted administration | Device review, summary inventory, restricted field changes, audit and immediate revocation | 0 new privileges on old grants. After enrollment, view and change defaults from the tablet independently. Old subscriptions, late responses and other Hosts cannot revive restricted data after downgrade |
| P2 · Sensitive tasks | User verification, temporary authorization, install and sync previews and outcome recovery | Test success and cancellation on physical devices. Expiry, changed targets or versions, disconnects, revocation and restarts prevent unconfirmed next steps. 0 duplicate effects after a lost response, with an explicit outcome or pending check |

**Minimum regression scenarios**. Exercise local access, same-origin web before and after step-up, View only, Collaborate, the full preset, a trusted device, an active unlock and revocation. Use a local Host and two remote Hosts with different grants, with direct and Relay routes. Switch Hosts on the same tablet. Change permissions during load, preview, write and disconnection. Cover mixed versions and denial of client-asserted authority.

**Rendered surfaces**. Inspect desktop 1440×900, landscape tablets 1180×820, 1024×640 and 860×640, portrait tablet 820×1180 and phone 390×844. Include light and dark, English and Simplified Chinese, narrow splits and touch. Retain screenshots and interaction evidence. Exercise real pairing, native verification and revocation in addition to permission tests.

[Host integration tests](../../../apps/host/src/connections/device-management.test.ts) cover separate pairings, revocation, receipts, expiry, concurrent changes, user verification and denial. They use real signatures from a synthetic authenticator. Verify native passkeys, cancellation and sync behavior on target systems. [Workbench tests](../../../packages/workbench-ui/src/device-management/access.test.tsx) cover shared subscriptions, permission denial, older endpoints and switching Hosts.
