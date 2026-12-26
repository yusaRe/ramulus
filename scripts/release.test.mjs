import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  accessSync,
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { deflateRawSync } from "node:zlib";
import { artifactBuildCompleted, artifactBuildStarted } from "../apps/desktop/scripts/dmg.mjs";
import { inspectMacArchivesAsync } from "../apps/desktop/scripts/mac-archives.mjs";
import {
  verifyReleaseSignatures,
  verifyReleaseSignaturesAsync,
} from "../apps/desktop/scripts/verify-release-signatures.mjs";
import { checkWeb, webDigest } from "./release.mjs";
import { buildVersion, nativeBuildVersion, releaseVersion } from "./release-version.mjs";

// Desktop can launch these tests with its own installed channel and version.
// Let each packaging fixture supply its complete build identity.
const metadataEnv = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => !/^(?:RAMULUS_|GITHUB_|INPUT_|CANDIDATE_SUMMARY$|BUILT_AT$)/.test(key)),
);

test("only stable and numbered beta releases share the Desktop version grammar", () => {
  assert.equal(releaseVersion("v1.20.0"), "1.20.0");
  assert.equal(releaseVersion("v0.0.1-beta.0"), "0.0.1-beta.0");
  for (const tag of ["v01.0.0", "v1.0.0-beta.01", "v1.0", "mobile-v1.0.0", "../v1.0.0"]) {
    assert.throws(() => releaseVersion(tag));
  }
});

test("Nightly package versions remain separate from the official Stable/Beta release grammar", () => {
  assert.equal(buildVersion("0.2.0-nightly.137"), "0.2.0-nightly.137");
  assert.equal(nativeBuildVersion("0.2.0-nightly.137"), "0.0.137");
  assert.equal(nativeBuildVersion("0.2.0-nightly.100000"), "0.1.34464");
  assert.equal(nativeBuildVersion("0.2.0-nightly.65536"), "0.1.0");
  assert.equal(nativeBuildVersion("0.2.0-beta.4"), "0.2.0-beta.4");
  for (const version of ["0.2.0-nightly.01", "0.2.0-nightly.-1", "0.2.0-alpha.1"]) {
    assert.throws(() => buildVersion(version), /Invalid build version/);
  }
  assert.throws(() => nativeBuildVersion("0.2.0-alpha.1"), /Invalid build version/);
  assert.throws(() => nativeBuildVersion(`1.2.3-nightly.${65536 ** 3}`), /native build number range/);
});

test("Linux Desktop artifacts normalize to release names and checksums ignore unpacked duplicates", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "desktop-linux-packaging-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const script = fileURLToPath(new URL("../apps/desktop/scripts/release-metadata.mjs", import.meta.url));

  for (const { distribution, version, product } of [
    { distribution: "", version: "1.2.3", product: "Ramulus" },
    { distribution: "nightly", version: "1.2.3-nightly.42", product: "Ramulus-Nightly" },
  ]) {
    const dist = join(cwd, product);
    mkdirSync(join(dist, "app-unpacked"), { recursive: true });
    mkdirSync(join(dist, "linux-unpacked"), { recursive: true });
    writeFileSync(join(dist, `${product}-${version}-linux-x64.AppImage`), "image");
    writeFileSync(join(dist, `${product}-${version}-linux-x64.AppImage.blockmap`), "blockmap");
    writeFileSync(join(dist, `${product}-${version}-linux-x64.deb`), "deb");
    writeFileSync(join(dist, `${product}-${version}-linux-x64.rpm`), "rpm");
    writeFileSync(join(dist, "builder-debug.yml"), "debug");
    writeFileSync(join(dist, "nightly-mac.yml"), "per-arch");
    writeFileSync(join(dist, "app-unpacked", "duplicate.bin"), "first");
    writeFileSync(join(dist, "linux-unpacked", "duplicate.bin"), "second");
    const env = { ...metadataEnv, RAMULUS_DISTRIBUTION: distribution, RAMULUS_RELEASE_VERSION: version };

    execFileSync(process.execPath, [script, "normalize-linux", dist], { cwd, env, stdio: "pipe" });
    execFileSync(process.execPath, [script, "checksums", dist], { cwd, env, stdio: "pipe" });

    for (const suffix of ["linux-x86_64.AppImage", "linux-amd64.deb", "linux-x86_64.rpm"]) {
      const name = `${product}-${version}-${suffix}`;
      assert.equal(existsSync(join(dist, name)), true);
      assert.match(readFileSync(join(dist, `${name}.sha256`), "utf8"), new RegExp(`  ${name}\\n$`));
    }
    assert.equal(existsSync(join(dist, `${product}-${version}-linux-x86_64.AppImage.blockmap`)), true);
    assert.equal(existsSync(join(dist, "builder-debug.yml.sha256")), false);
    assert.equal(existsSync(join(dist, "nightly-mac.yml.sha256")), false);
    assert.equal(existsSync(join(dist, "app-unpacked", "duplicate.bin.sha256")), false);
    assert.equal(existsSync(join(dist, "linux-unpacked", "duplicate.bin.sha256")), false);
  }
});
test("Desktop stamping resolves the installed Electron versions and Nightly build identity", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "desktop-stamp-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const desktop = join(cwd, "apps/desktop");
  mkdirSync(join(desktop, "scripts"), { recursive: true });
  mkdirSync(join(cwd, "scripts"));
  for (const path of [
    "apps/desktop/scripts/release-metadata.mjs",
    "scripts/release-version.mjs",
    "apps/desktop/package.json",
  ]) {
    copyFileSync(new URL(`../${path}`, import.meta.url), join(cwd, path));
  }
  for (const [name, version] of [
    ["electron", "40.1.2"],
    ["electron-updater", "6.1.2"],
  ]) {
    const dir = join(desktop, "node_modules", name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name, version }));
  }
  const githubEnv = join(cwd, "env");
  execFileSync(process.execPath, ["apps/desktop/scripts/release-metadata.mjs", "stamp"], {
    cwd,
    env: { ...metadataEnv, GITHUB_ENV: githubEnv, GITHUB_REF_TYPE: "branch", INPUT_CHANNEL: "beta" },
  });
  const pkg = JSON.parse(readFileSync(join(desktop, "package.json"), "utf8"));
  assert.equal(pkg.version, "0.0.0-beta.0");
  assert.equal(pkg.devDependencies.electron, "40.1.2");
  assert.equal(pkg.dependencies["electron-updater"], "6.1.2");
  assert.match(readFileSync(githubEnv, "utf8"), /^RELEASE_CHANNEL=beta$/m);

  const nightlyEnv = join(cwd, "nightly-env");
  const sha = "a".repeat(40);
  const builtAt = "2026-04-21T02:03:04.000Z";
  execFileSync(process.execPath, ["apps/desktop/scripts/release-metadata.mjs", "stamp"], {
    cwd,
    env: {
      ...metadataEnv,
      GITHUB_ENV: nightlyEnv,
      GITHUB_REF_NAME: "main",
      GITHUB_REF_TYPE: "branch",
      RAMULUS_DISTRIBUTION: "nightly",
      RAMULUS_RELEASE_VERSION: "0.2.0-nightly.100000",
      RAMULUS_RELEASE_SUMMARY: "Nightly update",
      RAMULUS_BUILD_SHA: sha,
      RAMULUS_BUILD_DATE: builtAt,
    },
  });
  const nightlyPkg = JSON.parse(readFileSync(join(desktop, "package.json"), "utf8"));
  assert.equal(nightlyPkg.version, "0.2.0-nightly.100000");
  assert.equal(nightlyPkg.productName, "Ramulus Nightly");
  assert.equal(nightlyPkg.shortVersionWindows, "0.1.34464.0");
  assert.match(readFileSync(nightlyEnv, "utf8"), /^VITE_RAMULUS_DISTRIBUTION=nightly$/m);
  assert.match(readFileSync(nightlyEnv, "utf8"), new RegExp(`^VITE_RAMULUS_BUILD_SHA=${sha}$`, "m"));
  assert.match(readFileSync(nightlyEnv, "utf8"), new RegExp(`^VITE_RAMULUS_BUILD_DATE=${builtAt}$`, "m"));
});

test("Nightly assembly verifies immutable Desktop and Host assets before writing updater manifests", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "desktop-nightly-package-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const script = fileURLToPath(new URL("../apps/desktop/scripts/release-metadata.mjs", import.meta.url));
  const inputs = join(cwd, "inputs");
  const output = join(cwd, "manifests");
  const version = "0.2.0-nightly.100000";
  const builtAt = "2026-04-21T02:03:04.000Z";
  const sha = "a".repeat(40);
  const baseUrl = `https://releases.ramulus.dev/nightly/builds/${version}`;
  const add = (name, content = Buffer.from(`fixture:${name}`)) => {
    const path = join(inputs, "artifacts", name);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, content);
  };
  const blockmap = deflateRawSync(Buffer.from(JSON.stringify({ files: [] })));
  const footer = Buffer.alloc(4);
  footer.writeUInt32BE(blockmap.length);
  const appImage = Buffer.concat([Buffer.from("app-image-payload"), blockmap, footer]);
  for (const name of [
    `Ramulus-Nightly-${version}-win-x64.exe`,
    `Ramulus-Nightly-${version}-win-x64.exe.blockmap`,
    `Ramulus-Nightly-${version}-mac-arm64.dmg`,
    `Ramulus-Nightly-${version}-mac-arm64.zip`,
    `Ramulus-Nightly-${version}-mac-arm64.zip.blockmap`,
    `Ramulus-Nightly-${version}-mac-x64.dmg`,
    `Ramulus-Nightly-${version}-mac-x64.zip`,
    `Ramulus-Nightly-${version}-mac-x64.zip.blockmap`,
    `Ramulus-Nightly-${version}-linux-amd64.deb`,
    `Ramulus-Nightly-${version}-linux-x86_64.rpm`,
    "Ramulus-computer-source.tar.gz",
    ...["darwin-arm64", "darwin-x64", "win32-x64", "linux-arm64-gnu", "linux-x64-gnu"].map(
      (target) => `ramulus-ai-host-${target}-${version}.tgz`,
    ),
    `ramulus-ai-host-linux-arm64-gnu-${version}.tar.gz`,
    `ramulus-ai-host-linux-x64-gnu-${version}.tar.gz`,
  ]) {
    add(name);
  }
  add(`Ramulus-Nightly-${version}-linux-x86_64.AppImage`, appImage);
  execFileSync(process.execPath, [script, "checksums", join(inputs, "artifacts")], {
    cwd,
    env: metadataEnv,
    stdio: "pipe",
  });

  const env = {
    ...metadataEnv,
    RAMULUS_DISTRIBUTION: "nightly",
    RAMULUS_RELEASE_VERSION: version,
    RAMULUS_BUILD_SHA: sha,
    RAMULUS_BUILD_DATE: builtAt,
    RAMULUS_RELEASE_SUMMARY: "Nightly update",
  };
  const assemble = () =>
    execFileSync(process.execPath, [script, "assemble-nightly", inputs, output, baseUrl], { cwd, env, stdio: "pipe" });
  assemble();
  const windows = JSON.parse(readFileSync(join(output, "nightly.yml"), "utf8"));
  const mac = JSON.parse(readFileSync(join(output, "nightly-mac.yml"), "utf8"));
  const linux = JSON.parse(readFileSync(join(output, "nightly-linux.yml"), "utf8"));
  for (const manifest of [windows, mac, linux]) {
    assert.equal(manifest.version, version);
    assert.equal(manifest.channel, "nightly");
    assert.equal(manifest.appId, "dev.ramulus.desktop.nightly");
    assert.equal(manifest.buildSha, sha);
    assert.equal(manifest.builtAt, builtAt);
    assert.match(manifest.path, new RegExp(`^${baseUrl}/Ramulus-Nightly-`));
    for (const entry of manifest.files) {
      assert.equal(entry.url.startsWith(`${baseUrl}/`), true);
      assert.equal(
        entry.sha512,
        createHash("sha512")
          .update(
            readFileSync(join(inputs, "artifacts", decodeURIComponent(new URL(entry.url).pathname.split("/").at(-1)))),
          )
          .digest("base64"),
      );
    }
  }
  assert.equal(mac.files.length, 2);
  assert.equal(linux.path.endsWith(`Ramulus-Nightly-${version}-linux-x86_64.AppImage`), true);
  assert.ok(linux.files[0].blockMapSize > 0);

  writeFileSync(join(inputs, "artifacts", `ramulus-ai-host-darwin-arm64-${version}.tgz.sha256`), "invalid\n");
  assert.throws(assemble, /Missing or invalid SHA-256 sidecar/);
});

test("Manual and tagged builds assemble all platforms and reject missing Linux packages", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "desktop-release-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const script = fileURLToPath(new URL("../apps/desktop/scripts/release-metadata.mjs", import.meta.url));
  const tag = "v1.2.3";
  const git = (...args) =>
    execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=test@example.org", ...args], { cwd });
  git("init", "--quiet");
  git("commit", "--allow-empty", "-m", "fixture");
  git("tag", "-a", tag, "-m", "[important] Fix startup");
  for (const preview of [true, false]) {
    const channel = preview ? "beta" : "stable";
    const version = preview ? "0.0.0-beta.0" : "1.2.3";
    const out = join(cwd, channel);
    const env = {
      ...metadataEnv,
      INPUT_CHANNEL: channel,
      GITHUB_REF_NAME: preview ? "main" : tag,
      GITHUB_REF_TYPE: preview ? "branch" : "tag",
      GITHUB_EVENT_NAME: preview ? "workflow_dispatch" : "push",
    };
    const assemble = () => execFileSync(process.execPath, [script, "assemble", cwd, out], { cwd, env, stdio: "pipe" });
    const add = (target, suffix) => {
      const dir = join(cwd, `ramulus-desktop-${target}-${channel}`);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, `Ramulus-${version}-${target}.${suffix}`), "fixture");
    };
    for (const target of ["mac-arm64", "mac-x64"]) {
      add(target, "dmg");
      add(target, "zip");
    }
    add("win-x64", "exe");
    add("linux-x64", "AppImage");
    assert.throws(assemble, /Expected one .deb/);
    add("linux-x64", "deb");
    assert.throws(assemble, /Expected one .rpm/);
    add("linux-x64", "rpm");
    assemble();
    for (const suffix of ["", "-mac", "-linux"]) {
      const file = join(out, `${preview ? "beta" : "latest"}${suffix}.yml`);
      const manifest = JSON.parse(readFileSync(file, "utf8"));
      assert.equal(manifest.version, version);
      assert.equal(manifest.releaseName, preview ? "v0.0.0-beta.0" : "[important] v1.2.3");
      assert.equal(manifest.ramulusSummary, preview ? "" : "Fix startup");
      assert.equal(manifest.files.length, suffix === "-mac" ? 2 : 1);
      for (const entry of manifest.files) {
        assert.equal(entry.size, 7);
        assert.equal(entry.sha512, createHash("sha512").update("fixture").digest("base64"));
      }
    }
  }
});

function desktopArtifacts(t, platform, arch, extensions) {
  const dir = mkdtempSync(join(tmpdir(), "release-desktop-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const version = "1.2.3-beta.4";
  for (const ext of extensions) writeFileSync(join(dir, `Ramulus-${version}-${platform}-${arch}.${ext}`), "fixture");
  return { dir, version, platform, arch };
}

const teamId = "ABCDE12345";
const signingIdentity = { name: `Developer ID Application: Fixture (${teamId})`, hash: "a".repeat(40) };
const keychainFile = "temporary signing.keychain";
const missingTimestamp = "A timestamp was expected but was not found.";

function dmgFixture(errors = [], identity = signingIdentity) {
  const events = [];
  const file = "Ramulus-Nightly-0.1.7-nightly.7401-mac-x64.dmg";
  const packager = {
    forceCodeSigning: true,
    config: { dmg: { writeUpdateInfo: false } },
    platformSpecificBuildOptions: { identity: "Fixture" },
    codeSigningInfo: { value: Promise.resolve({ keychainFile }) },
    helper: {
      async findSigningIdentity(mas, development, qualifier, keychain, config) {
        assert.deepEqual(
          [mas, development, qualifier, keychain, config.type],
          [false, false, "Fixture", keychainFile, "distribution"],
        );
        events.push("identity");
        return identity;
      },
      async notarizeIfProvided(target) {
        assert.equal(target, file);
        events.push("notarize");
      },
    },
  };
  const dependencies = {
    teamId,
    wait: async (ms) => events.push(ms),
    async execute(command, args, options) {
      assert.equal(command, "/usr/bin/codesign");
      assert.equal(args.at(-1), file);
      if (args[0] === "--display") {
        events.push("display");
        return { stderr: "Format=disk image\nTimestamp=Dec 26, 2026 at 12:00:00 AM\n" };
      }
      const force = events.includes("sign") ? ["--force"] : [];
      assert.deepEqual(args, [
        "--sign",
        signingIdentity.hash,
        "--keychain",
        keychainFile,
        "--timestamp",
        ...force,
        file,
      ]);
      assert.equal(options.timeout, 120_000);
      events.push("sign");
      if (errors.length) {
        const error = errors.shift();
        throw typeof error === "string"
          ? Object.assign(Error(error), { code: 1, stderr: `${file}: ${error}\n` })
          : error;
      }
    },
  };
  function verify(target, team) {
    assert.deepEqual([target, team], [file, teamId]);
    events.push("verify");
  }
  const run = (check = verify) => artifactBuildCompleted({ file, packager }, check, dependencies);
  return { events, packager, dependencies, run };
}

test("signed macOS packaging delegates DMG signing to the completion hook before verification", () => {
  const workflow = readFileSync(".github/workflows/package.yml", "utf8");
  assert.match(workflow, /--config\.forceCodeSigning=true/);
  assert.match(workflow, /--config\.dmg\.writeUpdateInfo=false/);
  assert.doesNotMatch(workflow, /--config\.dmg\.sign=true/);
  assert.match(workflow, /verify-release-signatures\.mjs/);
  assert.match(
    readFileSync("apps/desktop/electron-builder.yml", "utf8"),
    /^artifactBuildCompleted: \.\/scripts\/dmg\.mjs$/m,
  );
});

test("DMG timestamp recovery repeats only signing with the same key, then verifies and notarizes once", async () => {
  const first = dmgFixture();
  await first.run();
  assert.deepEqual(first.events, ["identity", "sign", "verify", "display", "notarize"]);
  for (const transient of [
    "The timestamp service is not available.",
    "The time source for the Timestamp Authority is not available.",
  ]) {
    const { run, events } = dmgFixture([missingTimestamp, transient]);
    await run();
    assert.deepEqual(events, ["identity", "sign", 5000, "sign", 15000, "sign", "verify", "display", "notarize"]);
  }
});

test("DMG signing stops after three timestamp errors and immediately on permanent or ambiguous failures", async () => {
  const exhausted = dmgFixture(Array(3).fill(missingTimestamp));
  await assert.rejects(exhausted.run(), /timestamp was expected/);
  assert.deepEqual(exhausted.events, ["identity", "sign", 5000, "sign", 15000, "sign"]);
  for (const failure of [
    "The timestamp was not trusted.",
    "The timestamp was not valid.",
    "errSecInternalComponent",
    "no identity found",
    Object.assign(Error("killed"), { code: null, signal: "SIGTERM", stderr: missingTimestamp }),
  ]) {
    const { run, events } = dmgFixture([failure]);
    await assert.rejects(run(), typeof failure === "string" ? { message: failure } : failure);
    assert.deepEqual(events, ["identity", "sign"]);
  }
});

test("DMG signing requires a matching Developer ID, the build keychain and disabled DMG update metadata", async () => {
  for (const identity of [
    null,
    { ...signingIdentity, name: "Developer ID Application: Fixture (OTHER12345)" },
    { ...signingIdentity, name: "Mac Developer: Fixture (ABCDE12345)" },
    { ...signingIdentity, hash: "-" },
  ]) {
    const { run, events } = dmgFixture([], identity);
    await assert.rejects(run(), /Developer ID Application/);
    assert.deepEqual(events, ["identity"]);
  }
  const { run, packager, events } = dmgFixture();
  packager.config.dmg.writeUpdateInfo = true;
  await assert.rejects(run(), /metadata/);
  packager.config.dmg.writeUpdateInfo = false;
  packager.codeSigningInfo.value = Promise.resolve({ keychainFile: null });
  await assert.rejects(run(), /keychain/);
  assert.deepEqual(events, []);
});

test("DMG verification and notarization failures never cause another signing attempt", async () => {
  const fixture = dmgFixture();
  await assert.rejects(
    fixture.run(() => {
      throw Error(missingTimestamp);
    }),
    /timestamp was expected/,
  );
  assert.deepEqual(fixture.events, ["identity", "sign"]);
  const unsignedTime = dmgFixture();
  const execute = unsignedTime.dependencies.execute;
  unsignedTime.dependencies.execute = (command, args, options) =>
    args[0] === "--display" ? { stderr: "Signed Time=local time only" } : execute(command, args, options);
  await assert.rejects(unsignedTime.run(), /secure timestamp/);
  assert.deepEqual(unsignedTime.events, ["identity", "sign", "verify"]);
  const rejected = dmgFixture();
  rejected.packager.helper.notarizeIfProvided = async () => {
    rejected.events.push("notarize");
    throw Error("notarization rejected");
  };
  await assert.rejects(rejected.run(), /notarization rejected/);
  assert.deepEqual(rejected.events, ["identity", "sign", "verify", "display", "notarize"]);
});

test("only signed DMGs go through the extra notarization step", async () => {
  const submitted = [];
  const packager = {
    config: { dmg: {} },
    helper: { notarizeIfProvided: async (file) => submitted.push(file) },
  };
  const checked = [];
  const verify = (file) => checked.push(file);
  const file = "Ramulus.dmg";
  await artifactBuildCompleted({ file, packager }, verify);
  packager.config.dmg.sign = true;
  for (const other of ["Ramulus.zip", "Ramulus.dmg.blockmap", "Ramulus.exe", "Ramulus.AppImage"]) {
    artifactBuildStarted({ file: other });
    await artifactBuildCompleted({ file: other, packager }, verify);
  }
  assert.deepEqual(checked, []);
  assert.deepEqual(submitted, []);
  await assert.rejects(
    artifactBuildCompleted({ file, packager }, () => {
      throw new Error("Wrong team");
    }),
    /Wrong team/,
  );
  assert.deepEqual(submitted, []);
  await artifactBuildCompleted({ file, packager }, verify);
  assert.deepEqual(checked, [file]);
  assert.deepEqual(submitted, [file]);
  packager.helper.notarizeIfProvided = async () => {
    throw new Error("Apple rejected DMG");
  };
  await assert.rejects(artifactBuildCompleted({ file, packager }, verify), /Apple rejected DMG/);
});

test("macOS ignores the artwork directory but rejects missing, duplicate or linked archives", (t) => {
  for (const arch of ["arm64", "x64"]) {
    const target = { ...desktopArtifacts(t, "mac", arch, ["zip", "dmg"]), teamId: "ABCDE12345" };
    mkdirSync(join(target.dir, ".dmg"));
    const base = join(target.dir, `Ramulus-${target.version}-mac-${arch}`);
    const verify = () =>
      verifyReleaseSignatures(target, (command, args) => {
        assert.equal(command, "/usr/bin/codesign");
        assert.equal(args.at(-1), `${base}.dmg`);
        throw new Error("Reached signature check");
      });
    assert.throws(verify, /Reached signature check/);
    for (const ext of ["dmg", "zip"]) {
      const archive = `${base}.${ext}`;
      const extra = join(target.dir, `extra.${ext}`);
      writeFileSync(extra, "duplicate");
      assert.throws(verify, /Expected one/);
      rmSync(extra);
      rmSync(archive);
      assert.throws(verify, /Expected one/);
      symlinkSync("missing", archive);
      assert.throws(verify, /Invalid release artifact/);
      rmSync(archive);
      writeFileSync(archive, "fixture");
    }
  }
});

test("macOS checks the DMG signature, ticket and Gatekeeper before mounting, then both enclosed apps", (t) => {
  const target = { ...desktopArtifacts(t, "mac", "arm64", ["zip", "dmg"]), teamId: "ABCDE12345" };
  const dmg = join(target.dir, "Ramulus-1.2.3-beta.4-mac-arm64.dmg");
  const checks = [];
  let applications = "/Applications";
  let background = "TIFF";
  let failAt;
  let mount;
  let zip;
  const verify = () =>
    verifyReleaseSignatures({ ...target, mountRoot: target.dir }, (command, args) => {
      if (process.platform === "darwin") accessSync(command, constants.X_OK);
      if (command === "/usr/bin/ditto") {
        zip = args.at(-1);
        mkdirSync(join(zip, "Ramulus.app"), { recursive: true });
      } else if (command === "/usr/bin/hdiutil" && args[0] === "attach") {
        assert.ok(args.includes("-readonly"));
        assert.ok(args.includes("-noautoopen"));
        assert.equal(args.at(-1), dmg);
        mount = args.at(-2);
        mkdirSync(join(mount, "Ramulus.app"), { recursive: true });
        symlinkSync(applications, join(mount, "Applications"));
        writeFileSync(join(mount, ".background.tiff"), background);
      } else {
        checks.push([command, ...args]);
        if (command === "/usr/bin/hdiutil" && args[0] === "detach") rmSync(mount, { recursive: true });
        if (checks.length === failAt) throw new Error("Invalid ticket or signature");
      }
    });
  verify();
  assert.deepEqual(checks[0].slice(0, 3), ["/usr/bin/codesign", "--verify", "--strict"]);
  assert.match(checks[0][3], /-R=anchor apple generic.*100\.6\.2\.6.*100\.6\.1\.13.*"ABCDE12345"/);
  assert.equal(checks[0][4], dmg);
  assert.deepEqual(checks[1], ["/usr/bin/xcrun", "stapler", "validate", dmg]);
  assert.deepEqual(checks[2], [
    "/usr/sbin/spctl",
    "--assess",
    "--type",
    "open",
    "--context",
    "context:primary-signature",
    dmg,
  ]);
  for (const [index, dir] of [
    [3, zip],
    [7, mount],
  ]) {
    const app = join(dir, "Ramulus.app");
    assert.deepEqual(checks[index], ["/usr/bin/codesign", "--verify", "--deep", "--strict", app]);
    assert.match(checks[index + 1][2], /-R=identifier "dev\.ramulus\.desktop".*100\.6\.1\.13.*"ABCDE12345"/);
    assert.deepEqual(checks[index + 2], ["/usr/bin/xcrun", "stapler", "validate", app]);
    assert.deepEqual(checks[index + 3], ["/usr/bin/syspolicy_check", "distribution", app]);
  }
  assert.deepEqual(checks.at(-1), ["/usr/bin/hdiutil", "detach", mount]);
  assert.equal(existsSync(mount), false);
  for (failAt of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]) {
    checks.length = 0;
    mount = undefined;
    assert.throws(verify, /Invalid ticket or signature/);
    if (failAt > 7) assert.deepEqual(checks.at(-1), ["/usr/bin/hdiutil", "detach", mount]);
    else assert.equal(mount, undefined);
    assert.equal(existsSync(zip), false);
  }
  failAt = undefined;
  applications = "/tmp";
  assert.throws(verify, /Invalid Applications link/);
  assert.deepEqual(checks.at(-1), ["/usr/bin/hdiutil", "detach", mount]);
  applications = "/Applications";
  background = "";
  assert.throws(verify, /Invalid Finder background/);
  assert.deepEqual(checks.at(-1), ["/usr/bin/hdiutil", "detach", mount]);
  target.teamId = "";
  assert.throws(verify, /APPLE_TEAM_ID/);
});

test("macOS archive inspection overlaps ZIP and DMG work and detaches after an async failure", async (t) => {
  const mountRoot = mkdtempSync(join(tmpdir(), "release-mac-mount-"));
  t.after(() => rmSync(mountRoot, { recursive: true, force: true }));
  const calls = [];
  const inspected = [];
  let active = 0;
  let peak = 0;
  const delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
  const execute = async (command, args) => {
    calls.push([command, args]);
    await delay(5);
    if (command === "/usr/bin/ditto") {
      const extracted = args.at(-1);
      mkdirSync(join(extracted, "Ramulus.app"), { recursive: true });
    } else if (command === "/usr/bin/hdiutil" && args[0] === "attach") {
      const image = args[args.indexOf("-mountpoint") + 1];
      mkdirSync(join(image, "Ramulus.app"), { recursive: true });
      symlinkSync("/Applications", join(image, "Applications"));
      writeFileSync(join(image, ".background.tiff"), "TIFF");
    } else if (command === "/usr/bin/hdiutil" && args[0] === "detach") {
      rmSync(args[1], { recursive: true, force: true });
    }
  };
  const inspect = async (app) => {
    inspected.push(app);
    active += 1;
    peak = Math.max(peak, active);
    await delay(20);
    active -= 1;
  };

  await inspectMacArchivesAsync("release.zip", "release.dmg", inspect, execute, mountRoot);

  assert.equal(inspected.length, 2);
  assert.equal(peak, 2);
  assert.equal(calls.filter(([command, args]) => command === "/usr/bin/hdiutil" && args[0] === "detach").length, 1);
  assert.deepEqual(readdirSync(mountRoot), []);
});

test("macOS async DMG inspection always detaches its mount point when app verification fails", async (t) => {
  const mountRoot = mkdtempSync(join(tmpdir(), "release-mac-mount-failure-"));
  t.after(() => rmSync(mountRoot, { recursive: true, force: true }));
  let mount;
  let detached = false;
  const execute = async (command, args) => {
    if (command === "/usr/bin/ditto") {
      mkdirSync(join(args.at(-1), "Ramulus.app"), { recursive: true });
    } else if (command === "/usr/bin/hdiutil" && args[0] === "attach") {
      mount = args[args.indexOf("-mountpoint") + 1];
      mkdirSync(join(mount, "Ramulus.app"), { recursive: true });
      symlinkSync("/Applications", join(mount, "Applications"));
      writeFileSync(join(mount, ".background.tiff"), "TIFF");
    } else if (command === "/usr/bin/hdiutil" && args[0] === "detach") {
      detached = true;
      rmSync(args[1], { recursive: true, force: true });
    }
  };
  const inspect = async (app) => {
    if (app.startsWith(`${mountRoot}/`)) throw new Error("App verification failed");
  };

  await assert.rejects(
    inspectMacArchivesAsync("release.zip", "release.dmg", inspect, execute, mountRoot),
    /App verification failed/,
  );
  assert.equal(detached, true);
  assert.equal(existsSync(mount), false);
  assert.deepEqual(readdirSync(mountRoot), []);
});

test("async macOS signature verification keeps the full validation chain", async (t) => {
  const target = { ...desktopArtifacts(t, "mac", "arm64", ["zip", "dmg"]), teamId: "ABCDE12345" };
  const mountRoot = target.dir;
  const checks = [];
  const execute = async (command, args) => {
    if (command === "/usr/bin/ditto") {
      mkdirSync(join(args.at(-1), "Ramulus.app"), { recursive: true });
    } else if (command === "/usr/bin/hdiutil" && args[0] === "attach") {
      const mount = args[args.indexOf("-mountpoint") + 1];
      mkdirSync(join(mount, "Ramulus.app"), { recursive: true });
      symlinkSync("/Applications", join(mount, "Applications"));
      writeFileSync(join(mount, ".background.tiff"), "TIFF");
    } else if (command === "/usr/bin/hdiutil" && args[0] === "detach") {
      rmSync(args[1], { recursive: true, force: true });
    } else {
      checks.push([command, ...args]);
    }
  };

  await verifyReleaseSignaturesAsync({ ...target, mountRoot }, execute);

  assert.equal(checks.filter(([command]) => command === "/usr/bin/codesign").length, 5);
  assert.equal(checks.filter(([command]) => command === "/usr/bin/xcrun").length, 3);
  assert.equal(checks.filter(([command]) => command === "/usr/sbin/spctl").length, 1);
  assert.equal(checks.filter(([command]) => command === "/usr/bin/syspolicy_check").length, 2);
  assert.deepEqual(readdirSync(mountRoot), [
    `Ramulus-1.2.3-beta.4-mac-arm64.dmg`,
    `Ramulus-1.2.3-beta.4-mac-arm64.zip`,
  ]);
});

test("signed Windows builds require the approved Authenticode certificate on both installer and app", (t) => {
  const target = { ...desktopArtifacts(t, "win", "x64", ["exe"]), winSignerSha256: "ab".repeat(32) };
  const valid = { status: "Valid", type: "Authenticode", sha256: "AB".repeat(32) };
  const other = { ...valid, sha256: "CD".repeat(32) };
  const verify = (installer, app) =>
    verifyReleaseSignatures(target, (command, args, env) => {
      assert.equal(command, "pwsh");
      assert.match(args.at(-1), /Get-AuthenticodeSignature -LiteralPath/);
      assert.match(args.at(-1), /GetCertHashString\(.*::SHA256\)/);
      return JSON.stringify(env.RAMULUS_SIGNATURE_PATH.endsWith(join("win-unpacked", "Ramulus.exe")) ? app : installer);
    });
  verify(valid, valid);
  assert.throws(() => verify({ ...valid, status: "HashMismatch" }, valid), /Invalid Authenticode/);
  assert.throws(() => verify(valid, { ...valid, status: "NotSigned" }), /Invalid Authenticode/);
  assert.throws(() => verify(valid, { ...valid, type: "Catalog" }), /Invalid Authenticode/);
  assert.throws(() => verify(valid, { ...valid, sha256: null }), /Invalid Authenticode/);
  assert.throws(() => verify(valid, other), /different signing certificates/);
  assert.throws(() => verify(other, other), /Unexpected Windows signing certificate/);
  for (const winSignerSha256 of [undefined, "", "ab".repeat(20), "xy".repeat(32)]) {
    assert.throws(() => verifyReleaseSignatures({ ...target, winSignerSha256 }), /WIN_SIGNER_SHA256/);
  }
  writeFileSync(join(target.dir, "unverified.exe"), "fixture");
  assert.throws(() => verify(valid, valid), /Expected one/);
});

test("Web digest and shell/service-worker validation bind HTML, worker, and assets", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "release-web-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const source = join(cwd, "dist");
  mkdirSync(join(source, "assets"), { recursive: true });
  const build = { id: "one", assets: ["/assets/app.js"], release: { version: "" } };
  writeFileSync(join(source, "sw.js"), `const build = ${JSON.stringify(build)};`);
  writeFileSync(join(source, "assets/app.js"), "fixture");
  writeFileSync(join(source, "index.html"), '<meta name="ramulus-shell" content="old">');
  assert.throws(() => checkWeb(source, ""), /must match/);
  writeFileSync(join(source, "index.html"), '<meta name="ramulus-shell" content="one">');
  assert.equal(checkWeb(source, ""), "one");
  const digestA = webDigest(source);
  writeFileSync(join(source, "assets/app.js"), "changed");
  assert.notEqual(webDigest(source), digestA);
});
