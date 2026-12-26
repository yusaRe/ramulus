[简体中文](../../zh-CN/engineering/nightly-recovery.md) · [Nightly build guide](nightly-builds.md)

# Nightly recovery and evidence

Nightly keeps three evidence stages separate:

| Stage | Required evidence | What it proves |
| --- | --- | --- |
| Regression | A fresh, successful full `Nightly` run on `main`, with every required job and matrix entry present. An explicit `Nightly audit-only marker` identifies an unchanged-source audit run. | The source passed the required checks. Audit-only success does not qualify a build. |
| Verified | A successful `Verify Nightly <regression_id>.<attempt> <sha>` job. | The exact source's platform set, manifests, provenance and digests passed verification. |
| Publicly checked | Successful `Distribute Nightly <regression_id>.<attempt> <sha>` and `Check Nightly <regression_id>.<attempt> <sha>` jobs. | Distribution completed and the public download paths passed their probes. Distribution success alone does not establish availability. |

## Scheduled checks

Eight-hour `Nightly` windows open at 03:23, 11:23 and 19:23 Singapore time. GitHub has three scheduled opportunities per window. The first run created in the window on `main` owns it, with the lower run ID breaking ties. The planner checks the complete window including queued, cancelled and failed runs. Missing or inconsistent history stops selection. Manual runs remain independent.

Later triggers record `Record duplicate Nightly trigger` in the gate. They skip audits, builds, distribution and retention, and cannot close alerts or replace the first result in the report. To recover a failed run, inspect the original attempt. All three triggers still depend on GitHub scheduling.

The first run selects the full matrix when `main` advances or when build history confirms a missing packaging trigger. Otherwise unchanged source needs only dependency audits. The audit-only marker makes that intentional scope visible to qualification and alerts. A missing marker, unexpected job, absent shard or unknown result is incomplete evidence and raises an alert.

`Nightly CI Alert` handles completed Nightly and Nightly Build runs immediately. When an automatic build skips all jobs, it checks the exact upstream attempt. A manual regression or a failed scheduled regression does not request automatic packaging. Unexpected skips still need investigation.

The watchdog checks the latest elapsed eight-hour slot after another 90 minutes for late starts to finish. Checks are scheduled for 12:53, 20:53 and 04:53 the following day in Singapore. The report assigns each scheduled run to the slot containing its creation time and keeps the original 08:00, 16:00 and midnight punctuality targets. A late result counts as a result even when it failed. The watchdog opens **Nightly deadline missed** for absent runs, missing packaging triggers or unfinished work. It closes that issue when a later check finds a known outcome. Unavailable history or unrecognized evidence fails the watchdog job.

When a late result arrives for the same or a later slot, it closes the missing-result issue immediately. A failed regression or delivery still has its own alert. A successful full regression waits for its automatic build result. Manual runs cannot clear a missing slot.

Issue updates run in sequence. Each category reuses its GitHub Actions issue. Recovery records the result and closes the issue in one update. A recurrence can reopen it only if GitHub Actions closed it as completed and it remains unlocked. A newer failure gets a fresh issue after a manual closure. The issue body records the last run and attempt or scheduled slot so repeated or delayed events cannot overwrite a newer diagnosis. A confirmed retry request defers notification until the next result. If the retry request fails, the original failure is reported immediately.

## Automatic recovery

The alert workflow retries failed jobs once on the first failed scheduled regression at the current `main` revision when every cause is a known setup or artifact transfer step, or a job cancelled before a runner was assigned. A failed gate check must have a matching upstream failure. A cancelled run, failed test, failed audit or unknown failure needs review. The next attempt still needs complete qualification evidence.

The 14-day report separates successful, failed and incomplete automatic Desktop, Host and Android packaging jobs by target. It excludes skipped jobs and manual builds. A platform build alone does not prove public availability. When the public endpoint still serves a valid older manifest, the read-only probe allows up to three minutes of backoff. The exact version, commit, manifest digest and all download and Web checks must still pass.

A failed Nightly Build may be retried automatically up to three total run attempts. Recovery requires all of the following:

- The original full regression still qualifies by its exact run ID and attempt.
- The regression SHA is still the current `main` tip.
- The failed run is the latest attempt and has concrete failed-job evidence.
- The retry limit has not been reached.

Recovery uses GitHub's **Re-run failed jobs** operation. It does not dispatch a new packaging request or allocate a second version. If distribution already succeeded and the public check failed, only the failed public check is eligible for retry. The successful distribution job is preserved. This also lets a pending recovery finish after a later unchanged-source audit-only Nightly run.

Recovery stops when the source is superseded, the exact regression evidence is unavailable or invalid, required API evidence is unknown, or the retry limit is reached. A withdrawn or already distributed build is not sent through distribution again. Review the alert and the distribution repository index history before taking any manual recovery action.

Each deadline check also looks back past audit-only runs to the most recent full regression at the current commit. Automatic recovery covers known pre-signing failures and failed public checks after verified distribution. It also covers a failed build where every affected job was a hosted Mac packaging job with zero executed steps, no assigned runner and an explicit GitHub acquisition failure annotation. Whole-run cancellation, ambiguous cancellations, mixed failures, signing failures and an uncertain index switch require review. A later manual build blocks the scheduled retry. GitHub can omit successful prerequisites on a partial rerun. A missing receipt can be recovered only from an earlier attempt of that same run. A later explicit result takes precedence.

For an intentional rebuild of the same commit, select protected distribution and enter the exact live version in `replace_version`. Allocation and publication both require that version to match the current index and its highest published version. A competing switch or withdrawal invalidates the request. Leave the input empty for ordinary recovery.

## Triage

1. Open the source `Nightly` run and verify its event, branch, full SHA, latest attempt and complete job matrix. An audit-only run is identified by its marker and is not a substitute for a full regression.
2. Open the linked `Nightly Build` run. Check `Verify`, `Distribute`, and `Check Nightly` separately. The exact job names include the regression ID, attempt and full SHA.
3. For a public-check failure, inspect the public manifest and each probed download/update path. The status report must continue to show the download as unverified until the exact public-check job succeeds.
4. For a stopped automatic retry, confirm whether `main` advanced, whether the maximum attempt count was reached, and whether the failed evidence was incomplete. Resolve source or workflow failures and rerun qualification.
5. If a maintainer manually dispatches `Nightly Build`, select the exact successful full Nightly run ID and attempt. Distribution remains opt-in, and the `nightly-distribution` environment, repository setting, signing requirements and protected credentials remain in force. Internal unsigned rehearsals do not count as public downloads.

Use **Re-run failed jobs** only after reviewing the failed attempt and the current source. Avoid **Re-run all jobs** after distribution succeeded, because a successful publication must not be replayed to repair a public probe. Never republish a withdrawn version.
