import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { rootCertificates } from "node:tls";
import { nightlyBuilderConfig } from "../../apps/desktop/electron-builder-nightly.mjs";
import { desktopRuntimeIdentity } from "../../apps/desktop/src/main/distribution.ts";
import { NIGHTLY_DESKTOP_APP_ID, NIGHTLY_FEED_URL } from "../../apps/desktop/src/main/nightly-updates.ts";
import { resolveDesktopUpdateTarget } from "../../apps/desktop/src/main/update-package.ts";
import {
  expectedAssets,
  feeds,
  hostTargets,
  nightlyAppId,
  nightlyOrigin,
} from "../../infra/releases-worker/nightly.mjs";
import { hostedNightlyOrigin } from "../../infra/releases-worker/nightly-web-assets.mjs";
import { RAMULUS_URLS } from "../../packages/core/src/official-urls.ts";
import { WORKBENCH_HOST_PROTOCOL, WORKBENCH_MIN_HOST_PROTOCOL } from "../../packages/workbench-ui/src/nightly-build.ts";
import { standaloneIdentity } from "../npm/host/start.mjs";

const root = new URL("../../", import.meta.url);
const read = (path) => readFileSync(new URL(path, root), "utf8");
// Use the same parser as electron-builder-nightly.mjs, including in the CI contract job.
const { parse } = createRequire(new URL("apps/desktop/package.json", root))("yaml");
const packages = parse(read(".github/workflows/package.yml")).jobs;
const desktop = parse(read("apps/desktop/electron-builder.yml"));
const version = "1.2.3-nightly.1234";
const config = nightlyBuilderConfig(version);
const identity = desktopRuntimeIdentity("nightly");
const files = [
  ...expectedAssets({
    version,
    signing: { mac: true, win: true },
    standalone: true,
    android: true,
    hostedWeb: true,
  }).values(),
];

test("Nightly forwards signing context to both trusted packaging workflows", () => {
  const { jobs } = parse(read(".github/workflows/nightly-build.yml"));
  assert.deepEqual(
    Object.keys(jobs)
      .filter((key) => jobs[key].secrets === "inherit")
      .sort(),
    ["android", "package"],
  );
  assert.equal(jobs.android.uses, "./.github/workflows/nightly-android.yml");
  assert.equal(jobs.package.uses, "./.github/workflows/package.yml");
  for (const key of ["android", "package"]) assert.deepEqual(jobs[key].needs, ["qualify", "plan"]);
});

test("macOS releases and Nightly use the same profile before Rust cache lookup and preserve fast rehearsal", () => {
  const { steps } = packages.desktop;
  const profile = steps.findIndex((step) => step.run?.includes("CARGO_PROFILE_RELEASE_LTO=thin"));
  const cache = steps.findIndex((step) => step.uses?.startsWith("Swatinem/rust-cache@"));
  const build = steps.findIndex((step) => step.run?.includes("cargo build --locked --release"));
  assert.ok(profile >= 0 && profile < cache && cache < build);
  assert.equal(steps[profile].if, "matrix.platform == 'mac' && env.FAST_REHEARSAL != 'true'");
  assert.match(packages.desktop.env.FAST_REHEARSAL, /inputs.scope == 'rehearsal' && !fromJSON\(inputs.signing\).mac/);
  assert.match(steps[profile].run, /CARGO_PROFILE_RELEASE_LTO=thin" >> "\$GITHUB_ENV"/);
  assert.match(steps[profile].run, /CARGO_PROFILE_RELEASE_CODEGEN_UNITS=8" >> "\$GITHUB_ENV"/);
  assert.doesNotMatch(steps[profile].run, /CARGO_PROFILE_RELEASE_OPT_LEVEL/);
  assert.match(steps[cache].with.key, /FAST_REHEARSAL == 'true' && 'unsigned-v1' \|\| ''/);
  assert.equal(steps[build].env.CACHE_HIT, `\${{ steps.${steps[cache].id}.outputs.cache-hit }}`);
  assert.match(steps[build].run, /CARGO_PROFILE_RELEASE_LTO=off/);
  assert.match(steps[build].run, /CARGO_PROFILE_RELEASE_OPT_LEVEL=1/);
  assert.match(steps[build].run, /pnpm computer:check-licenses >"\$license_log" 2>&1 &/);
  assert.match(steps[build].run, /wait "\$license_pid"/);
  assert.match(steps[build + 1].run, /unset CARGO_PROFILE_RELEASE_LTO CARGO_PROFILE_RELEASE_CODEGEN_UNITS/);
});

test("already compressed installers, Host archives and the release bundle skip recompression", () => {
  const { jobs } = parse(read(".github/workflows/release.yml"));
  for (const job of [packages.desktop, packages.host, jobs["assemble-draft"]]) {
    const upload = job.steps.find((step) => step.uses?.startsWith("actions/upload-artifact@"));
    assert.equal(upload.with["compression-level"], 0);
    assert.equal(upload.with["if-no-files-found"], "error");
    assert.equal(upload.with["retention-days"], 14);
  }
});

test("only automatic Nightly packaging yields capacity before reserving a version", () => {
  const { jobs } = parse(read(".github/workflows/nightly-build.yml"));
  const steps = jobs.plan.steps;
  const capacity = steps.findIndex((step) => step.run === "node scripts/ci/nightly-capacity.mjs");
  assert.ok(capacity >= 0 && capacity < steps.findIndex((step) => step.id === "reserve"));
  assert.equal(steps[capacity].if, "github.event_name == 'workflow_run'");
});

test("retention requires successful distribution and public checks even after a skipped dependency", () => {
  const { retention } = parse(read(".github/workflows/nightly-build.yml")).jobs;
  for (const job of ["distribute", "public-check"]) {
    assert.ok(retention.needs.includes(job));
    assert.ok(retention.if.includes(`needs.${job}.result == 'success'`));
  }
});

test("only eligible automatic iOS checks wait for the corresponding Desktop request", () => {
  const { jobs } = parse(read(".github/workflows/nightly-ios.yml"));
  const steps = jobs.qualify.steps;
  const index = steps.findIndex((step) => step.run === "node scripts/ci/nightly-capacity.mjs ios");
  assert.ok(index > steps.findIndex((step) => step.id === "check"));
  assert.equal(steps[index].if, "github.event_name == 'workflow_run' && steps.check.outputs.eligible == 'true'");
  assert.equal(steps[index].env.REGRESSION_ID, jobs.qualify.outputs.run);
  assert.match(steps[index].env.REGRESSION_ATTEMPT, /steps\.check\.outputs\.attempt/);
  assert.equal(jobs.ios.needs, "qualify");
});

test("shared packaging jobs, platform feeds, native targets and Nightly manifest stay in lockstep", () => {
  for (const workflow of ["release", "nightly-build"]) {
    const jobs = Object.values(parse(read(`.github/workflows/${workflow}.yml`)).jobs);
    assert.equal(jobs.filter((job) => job.uses === "./.github/workflows/package.yml").length, 1);
  }
  const native = packages.desktop.strategy.matrix.include;
  const installers = files.filter((file) => file.kind === "desktop");
  assert.deepEqual(new Set(native.map((row) => row.runtime_target)), new Set(installers.map((file) => file.target)));
  const targets = packages.host.strategy.matrix.include.map((row) => row.target).sort();
  assert.deepEqual(targets, [...hostTargets].sort());
  for (const { platform, arch, runtime_target: runtime } of native) {
    const [os] = runtime.split("-");
    const target = resolveDesktopUpdateTarget(os, arch, true);
    assert.equal(target.target, runtime);
    const extensions = desktop[platform].target.map((format) => (format === "nsis" ? "exe" : format));
    assert.deepEqual(config[platform].target, desktop[platform].target);
    const names = installers.filter((file) => file.target === runtime).map((file) => file.name);
    assert.deepEqual(names.map((name) => name.split(".").at(-1)).sort(), extensions.sort());
    assert.ok(
      feeds[`nightly${target.feedSuffix}.yml`].some((suffix) => names.includes(`Ramulus-Nightly-${version}-${suffix}`)),
    );
  }
  for (const target of targets)
    assert.ok(files.some((file) => file.name === `ramulus-ai-host-${target}-${version}.tgz`));
  assert.ok(files.some((file) => file.name === `Ramulus-Nightly-${version}-android.apk`));
  for (const field of ["files", "extraResources", "asar", "asarUnpack"])
    assert.deepEqual(config[field], desktop[field]);
});

test("installation, URLs, native handlers and managed Host protocol agree across channels", () => {
  const official = desktopRuntimeIdentity("stable");
  const beta = desktopRuntimeIdentity("beta");
  for (const key of ["appId", "appName", "protocolScheme", "cliCommand", "homeName"]) {
    assert.equal(official[key], beta[key]);
    assert.notEqual(identity[key], official[key]);
  }
  for (const key of ["bin", "profile", "port"])
    assert.notEqual(standaloneIdentity(version)[key], standaloneIdentity("1.2.3")[key]);
  assert.equal(official.appId, desktop.appId);
  for (const id of [nightlyAppId, NIGHTLY_DESKTOP_APP_ID, config.appId]) assert.equal(id, identity.appId);
  assert.deepEqual(
    config.protocols.flatMap((p) => p.schemes),
    [identity.protocolScheme],
  );
  assert.deepEqual(config.linux.mimeTypes, [`x-scheme-handler/${identity.protocolScheme}`]);
  assert.equal(config.productName, identity.appName);
  for (const key of ["mac", "win", "linux"])
    assert.ok(existsSync(new URL(config[key].icon, new URL("apps/desktop/", root))));
  const gradle = read("apps/mobile/android/app/build.gradle");
  assert.ok(gradle.includes(`customUrlScheme: '${identity.protocolScheme}'`));
  assert.ok(gradle.includes(`appLabel: '${identity.appName}'`));
  for (const url of [NIGHTLY_FEED_URL, `${config.publish.url}/`, RAMULUS_URLS.downloadNightly])
    assert.equal(url, nightlyOrigin);
  assert.equal(RAMULUS_URLS.webAppNightly, hostedNightlyOrigin);
  assert.equal(new URL(RAMULUS_URLS.webInviteNightly).origin, hostedNightlyOrigin);
  assert.ok(
    read("infra/releases-worker/wrangler.nightly-web.toml").includes(
      `pattern = "${new URL(hostedNightlyOrigin).host}"`,
    ),
  );
  const protocol = Number(
    /export const DESKTOP_HOST_PROTOCOL = (\d+);/.exec(read("packages/host-service/src/index.ts"))?.[1],
  );
  assert.equal(protocol, WORKBENCH_HOST_PROTOCOL);
  assert.ok(WORKBENCH_MIN_HOST_PROTOCOL <= protocol);
});

test("Android verification checks the certificate independently of SDK signer labels", () => {
  const workflow = read(".github/workflows/nightly-android.yml");
  const script = /verify --print-certs-pem "\$apk_path" \| node --input-type=module -e '([^']+)'/.exec(workflow)?.[1];
  assert.ok(script);
  const check = (input) =>
    spawnSync(process.execPath, ["--input-type=module", "-e", script], { input, encoding: "utf8" });
  const [one, two] = rootCertificates;
  const digest = new X509Certificate(one).fingerprint256.replaceAll(":", "").toLowerCase();
  assert.equal(check(`Signer #1 certificate:\n${one}`).stdout.trim(), digest);
  assert.equal(check(`Signer #1\n${one}\nSigner #1 (SDK 35)\n${one}`).stdout.trim(), digest);
  assert.notEqual(check(`Signer #1 certificate SHA-256 digest: ${digest}`).status, 0);
  assert.notEqual(check(`${one}\n${two}`).status, 0);
  assert.match(workflow, /"\$signer_digest" != "\$expected_digest"/);
});
