import { execFile, execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { verifyDmgSignature } from "./verify-release-signatures.mjs";

// Finder takes the window size from the first image. electron-builder combines
// the PNG pair into a single multi-resolution TIFF before writing the volume.
export function artifactBuildStarted({ file }) {
  if (!file.endsWith(".dmg")) return;
  const output = resolve(import.meta.dirname, "../dist/.dmg");
  const artwork = resolve(import.meta.dirname, "../build/dmg-background.svg");
  mkdirSync(output, { recursive: true });
  const retina = resolve(output, "background@2x.png");
  execFileSync("/usr/bin/sips", ["-s", "format", "png", artwork, "--out", retina]);
  execFileSync("/usr/bin/sips", ["-Z", "568", retina, "--out", resolve(output, "background.png")]);
}

const run = promisify(execFile);
const retryDelays = [5_000, 15_000];
// macOS Security errors errSecTimestampMissing, errSecTimestampServiceNotAvailable
// and errSecTimestampTimeNotAvailable. Trust and certificate failures are terminal.
const timestampErrors = [
  "A timestamp was expected but was not found.",
  "The timestamp service is not available.",
  "The time source for the Timestamp Authority is not available.",
];

async function signDmg(file, packager, teamId, execute, wait) {
  const options = packager.platformSpecificBuildOptions;
  if (packager.config.dmg?.writeUpdateInfo !== false) throw Error("Sign the DMG before generating update metadata");
  if (!/^[A-Z0-9]{10}$/.test(teamId ?? "") || options.identity === null) throw Error("Missing DMG signing identity");
  // Use the same temporary keychain and distribution identity lookup as the app.
  const { keychainFile } = await packager.codeSigningInfo.value;
  if (!keychainFile) throw Error("Missing DMG signing keychain");
  const identity = await packager.helper.findSigningIdentity(false, false, options.identity, keychainFile, {
    ...options,
    type: "distribution",
  });
  if (
    !identity?.name?.startsWith("Developer ID Application: ") ||
    !identity.name.endsWith(`(${teamId})`) ||
    !/^[a-f0-9]{40}$/i.test(identity.hash ?? "")
  ) {
    throw Error("Expected a Developer ID Application identity for the release team");
  }

  const args = ["--sign", identity.hash, "--keychain", keychainFile, "--timestamp"];
  for (let attempt = 0; ; attempt++) {
    try {
      // A failed timestamp request can leave a partial signature on this build's image.
      await execute("/usr/bin/codesign", [...args, ...(attempt ? ["--force"] : []), file], {
        timeout: 120_000,
        env: { ...process.env, LC_ALL: "C" },
      });
      return;
    } catch (error) {
      const message = error.stderr?.toString().trim() ?? "";
      const transient = error.code === 1 && timestampErrors.some((reason) => message.endsWith(reason));
      const delay = retryDelays[attempt];
      if (!transient || delay === undefined) throw error;
      console.warn(`DMG timestamp unavailable. Retrying codesign in ${delay / 1000}s (attempt ${attempt + 2} of 3).`);
      await wait(delay);
    }
  }
}

export async function artifactBuildCompleted(
  { file, packager },
  verify = verifyDmgSignature,
  { execute = run, wait = sleep, teamId = process.env.APPLE_TEAM_ID } = {},
) {
  if (!file.endsWith(".dmg")) return;
  if (!packager.config.dmg?.sign) {
    if (!packager.forceCodeSigning) return;
    await signDmg(file, packager, teamId, execute, wait);
  }
  // Never retry verification or submit an image for notarization twice.
  verify(file, teamId);
  if (packager.forceCodeSigning) {
    const { stderr } = await execute("/usr/bin/codesign", ["--display", "--verbose=4", file], {
      timeout: 30_000,
      env: { ...process.env, LC_ALL: "C" },
    });
    if (!/^Timestamp=.+/m.test(stderr)) throw Error("DMG signature has no secure timestamp");
  }
  await packager.helper.notarizeIfProvided(file);
}
