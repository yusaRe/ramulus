import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { RAMULUS_URLS } from "@ramulus/core/official-urls";
import { policyReadBackoff } from "@ramulus/core/release-policy";
import { DESKTOP_HOST_PROTOCOL } from "./index.ts";

const channelsFeed = RAMULUS_URLS.channelsManifest;
const releases = "https://api.github.com/repos/ramulus-ai/ramulus/releases?per_page=100";
const githubDownloads = "https://github.com/ramulus-ai/ramulus/releases/download/";
const releasesDownloads = `${RAMULUS_URLS.releases}/`;
export const releaseVersionPattern =
  /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})(?:-beta\.(0|[1-9]\d{0,8}))?$/;

const nightlyVersionPattern = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})-nightly\.([1-9]\d{0,8})$/;
const nightlyBase = `${releasesDownloads}nightly/`;

export function isNightlyHost(version: string) {
  return nightlyVersionPattern.test(version);
}

export function isHostRelease(version: string) {
  return releaseVersionPattern.test(version) || isNightlyHost(version);
}

export interface ReleaseAsset {
  version: string;
  url: string;
  fallbackUrl?: string;
  size: number;
  digest: string;
  /** Set only when the Nightly manifest authorizes the Desktop protocol. */
  nightlyDesktopSha?: string;
}

export class ReleaseError extends Error {
  readonly reason: "integrity" | "download";
  constructor(reason: "integrity" | "download") {
    super(reason);
    this.reason = reason;
  }
}

export function compareReleases(a: string, b: string) {
  if (isNightlyHost(a) !== isNightlyHost(b)) throw new ReleaseError("integrity");
  const parts = (v: string) => {
    const match = releaseVersionPattern.exec(v) ?? nightlyVersionPattern.exec(v);
    if (!match) throw new ReleaseError("integrity");
    return [Number(match[1]), Number(match[2]), Number(match[3]), match[4] ? Number(match[4]) : Infinity];
  };
  const right = parts(b);
  for (const [i, n] of parts(a).entries()) if (n !== right[i]) return n - (right[i] ?? 0);
  return 0;
}

let name: string | undefined;
export function standaloneName() {
  if (name) return name;
  const header =
    process.platform === "linux"
      ? (process.report.getReport() as { header: { glibcVersionRuntime?: string } }).header
      : null;
  const suffix = header ? (header.glibcVersionRuntime ? "-gnu" : "-musl") : "";
  name = `@ramulus-ai/host-${process.platform}-${process.arch}${suffix}`;
  return name;
}

function targetKey() {
  return standaloneName().replace("@ramulus-ai/host-", "");
}

type Release = {
  tag_name?: string;
  draft?: boolean;
  prerelease?: boolean;
  immutable?: boolean;
  assets?: { name: string; size: number; digest: string; browser_download_url: string }[];
};

type ChannelAssetEntry = {
  name?: unknown;
  url?: unknown;
  fallbackUrl?: unknown;
  size?: unknown;
  sha256?: unknown;
};

type ChannelEntry = {
  important?: unknown;
  version?: unknown;
  tag?: unknown;
  desktop?: {
    version?: unknown;
    tag?: unknown;
    desktopHostProtocol?: unknown;
  };
  host?: {
    version?: unknown;
    tag?: unknown;
    desktopHostProtocol?: unknown;
    targets?: Record<string, ChannelAssetEntry>;
  };
};

export type ChannelsManifest = {
  schema?: unknown;
  channels?: {
    stable?: ChannelEntry | null;
    beta?: ChannelEntry | null;
  };
};

type ReleaseSource = "npm" | "desktop" | "desktop-host";
type Update = { kind: "desktop"; version: string } | { kind: "download"; version: string; asset: ReleaseAsset };

function archiveName(version: string) {
  return `${standaloneName().replace("@ramulus-ai/", "ramulus-ai-")}-${version}.tgz`;
}

function desktopChecksum(file: string) {
  return `${file}.desktop-v${DESKTOP_HOST_PROTOCOL}.sha256`;
}

export function isTrustedDownloadUrl(url: string, version: string, file: string): boolean {
  return (
    url === `${releasesDownloads}v${version}/${file}` ||
    url === `${githubDownloads}v${version}/${file}` ||
    url === `${githubDownloads}npm-v${version}/${file}`
  );
}

function parseTag(tagName: string, allowedPrefixes: readonly string[]): { prefix: string; version: string } | null {
  for (const prefix of allowedPrefixes) {
    if (!tagName.startsWith(prefix)) continue;
    const version = tagName.slice(prefix.length);
    if (releaseVersionPattern.test(version)) return { prefix, version };
  }
  return null;
}

function validateChannelAsset(entry: ChannelAssetEntry | undefined, version: string, file: string): ReleaseAsset {
  if (
    !entry ||
    entry.name !== file ||
    typeof entry.url !== "string" ||
    !isTrustedDownloadUrl(entry.url, version, file) ||
    typeof entry.sha256 !== "string" ||
    !/^[a-f0-9]{64}$/.test(entry.sha256) ||
    typeof entry.size !== "number" ||
    !Number.isSafeInteger(entry.size) ||
    entry.size <= 0 ||
    entry.size > 1024 ** 3
  )
    throw new ReleaseError("integrity");
  let fallbackUrl: string | undefined;
  if (entry.fallbackUrl !== undefined && entry.fallbackUrl !== null) {
    if (typeof entry.fallbackUrl !== "string" || !isTrustedDownloadUrl(entry.fallbackUrl, version, file))
      throw new ReleaseError("integrity");
    fallbackUrl = entry.fallbackUrl;
  }
  return {
    version,
    url: entry.url,
    ...(fallbackUrl ? { fallbackUrl } : {}),
    size: entry.size,
    digest: entry.sha256,
  };
}

/** Primary release selector backed by `https://releases.ramulus.dev/channels.json`. */
export function selectChannelRelease(
  manifest: ChannelsManifest | null | undefined,
  current: string,
  source: ReleaseSource,
): Update | null {
  if (isNightlyHost(current)) throw new ReleaseError("integrity");
  if (!manifest || manifest.schema !== 1 || typeof manifest.channels !== "object" || manifest.channels === null) {
    throw new ReleaseError("integrity");
  }
  const allowBeta = current.includes("-beta.");
  const entries: Array<{ channel: "stable" | "beta"; data: ChannelEntry }> = [];
  if (manifest.channels.stable) entries.push({ channel: "stable", data: manifest.channels.stable });
  if (allowBeta && manifest.channels.beta) entries.push({ channel: "beta", data: manifest.channels.beta });

  const pickDesktop = (): { kind: "desktop"; version: string } | null => {
    const candidates = entries.flatMap(({ channel, data }) => {
      const version = data.desktop?.version;
      if (typeof version !== "string") return [];
      if (!releaseVersionPattern.test(version) || (channel === "stable" && version.includes("-beta.")))
        throw new ReleaseError("integrity");
      if (compareReleases(version, current) <= 0) return [];
      return [version];
    });
    const best = candidates.sort((a, b) => compareReleases(b, a))[0];
    return best ? { kind: "desktop", version: best } : null;
  };

  if (source === "desktop") return pickDesktop();

  const hostCandidates = entries.flatMap(({ channel, data }) => {
    const host = data.host;
    if (!host || typeof host.version !== "string") return [];
    const version = host.version;
    if (!releaseVersionPattern.test(version) || (channel === "stable" && version.includes("-beta.")))
      throw new ReleaseError("integrity");
    if (compareReleases(version, current) <= 0) return [];
    if (source === "desktop-host" && host.desktopHostProtocol !== DESKTOP_HOST_PROTOCOL) return [];
    return [{ version, host }];
  });

  const bestHost = hostCandidates.sort((a, b) => compareReleases(b.version, a.version))[0];
  if (!bestHost) return source === "desktop-host" ? pickDesktop() : null;

  const file = archiveName(bestHost.version);
  const raw = bestHost.host.targets?.[targetKey()];
  const asset = validateChannelAsset(raw, bestHost.version, file);
  return { kind: "download", version: bestHost.version, asset };
}

/** GitHub Releases fallback selector supporting unified `v*` and legacy `npm-v*` releases. */
export function selectRelease(feed: Release[], current: string, source: ReleaseSource): Update | null {
  if (isNightlyHost(current)) throw new ReleaseError("integrity");
  const prefixes = source === "desktop" ? (["v"] as const) : (["v", "npm-v"] as const);
  const newer = feed
    .flatMap((entry) => {
      if (entry?.immutable !== true || entry.draft !== false || typeof entry.tag_name !== "string") return [];
      const parsed = parseTag(entry.tag_name, prefixes);
      if (!parsed) return [];
      const { prefix, version } = parsed;
      if (compareReleases(version, current) <= 0) return [];
      if (entry.prerelease !== version.includes("-beta.") || (!current.includes("-beta.") && entry.prerelease))
        return [];
      const file = archiveName(version);
      if (source === "npm" && prefix === "v" && !entry.assets?.some((item) => item?.name?.endsWith(".tgz"))) return [];
      if (source === "desktop-host" && !entry.assets?.some((item) => item?.name === desktopChecksum(file))) return [];
      return [{ entry, prefix, version }];
    })
    .sort((a, b) => {
      const order = compareReleases(b.version, a.version);
      if (order !== 0) return order;
      return a.prefix === "v" ? -1 : 1;
    })[0];
  if (!newer) return source === "desktop-host" ? selectRelease(feed, current, "desktop") : null;
  const { entry, prefix, version } = newer;
  if (source === "desktop") return { kind: "desktop" as const, version };
  const file = archiveName(version);
  const matches = entry.assets?.filter((item) => item?.name === file);
  const asset = matches?.length === 1 ? matches[0] : null;
  const url = `${githubDownloads}${prefix}${version}/${file}`;
  if (
    !asset ||
    asset.browser_download_url !== url ||
    !/^sha256:[a-f0-9]{64}$/.test(asset.digest) ||
    !Number.isSafeInteger(asset.size) ||
    asset.size <= 0 ||
    asset.size > 1024 ** 3
  )
    throw new ReleaseError("integrity");
  if (source === "desktop-host") {
    // The checksum is deterministic. Verify its bytes using the feed digest without another request.
    const markers = entry.assets?.filter((item) => item?.name === desktopChecksum(file));
    const marker = markers?.length === 1 ? markers[0] : null;
    const checksum = `${asset.digest.slice(7)}  ${file}\n`;
    if (
      !marker ||
      marker.browser_download_url !== desktopChecksum(url) ||
      marker.size !== Buffer.byteLength(checksum) ||
      marker.digest !== `sha256:${createHash("sha256").update(checksum).digest("hex")}`
    )
      throw new ReleaseError("integrity");
  }
  return {
    kind: "download" as const,
    version,
    asset: { version, url, size: asset.size, digest: asset.digest.slice(7) },
  };
}

async function fetchBytesBounded(
  url: string,
  timeoutMs: number,
  maxBytes: number,
  allowTrustedRedirect = false,
): Promise<Buffer> {
  let currentUrl = url;
  for (let hop = 0; hop < 3; hop += 1) {
    const signal = AbortSignal.timeout(timeoutMs);
    const request = () => fetch(currentUrl, { signal, redirect: allowTrustedRedirect ? "manual" : "error" });
    let response = await request();
    if (url === RAMULUS_URLS.releasePolicy) {
      const backoff = policyReadBackoff(response.status, response.headers.get("retry-after"));
      if (backoff !== null) {
        await response.body?.cancel();
        await delay(backoff, undefined, { signal });
        response = await request();
      }
    }
    if (allowTrustedRedirect && response.status >= 300 && response.status < 400) {
      const next = response.headers.get("location");
      if (!next) throw new ReleaseError("integrity");
      const parsed = new URL(next, currentUrl);
      if (
        parsed.protocol !== "https:" ||
        !["github.com", "objects.githubusercontent.com", "release-assets.githubusercontent.com"].includes(
          parsed.hostname,
        )
      ) {
        throw new ReleaseError("integrity");
      }
      currentUrl = parsed.toString();
      continue;
    }
    if (!response.ok || !response.body) throw new ReleaseError("download");
    const parts: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > maxBytes) throw new ReleaseError("integrity");
      parts.push(chunk);
    }
    return Buffer.concat(parts);
  }
  throw new ReleaseError("integrity");
}

export async function fetchJsonBounded(url: string, timeoutMs: number, maxBytes: number): Promise<unknown> {
  const bytes = await fetchBytesBounded(url, timeoutMs, maxBytes, false);
  try {
    return JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new ReleaseError("integrity");
  }
}

async function fetchReleaseChannelsAsset(feed: Release[], current: string): Promise<ChannelsManifest | null> {
  const allowBeta = current.includes("-beta.");
  const candidates = feed
    .flatMap((entry) => {
      if (entry?.immutable !== true || entry.draft !== false || typeof entry.tag_name !== "string") return [];
      const parsed = parseTag(entry.tag_name, ["v"]);
      if (!parsed) return [];
      if (entry.prerelease !== parsed.version.includes("-beta.") || (!allowBeta && entry.prerelease)) return [];
      const asset = entry.assets?.find((item) => item?.name === "channels.json");
      if (!asset) return [];
      return [{ tag: entry.tag_name, version: parsed.version, asset }];
    })
    .sort((a, b) => compareReleases(b.version, a.version));
  const newest = candidates[0];
  if (!newest) return null;
  const { tag, asset } = newest;
  if (
    asset.browser_download_url !== `${githubDownloads}${tag}/channels.json` ||
    !/^sha256:[a-f0-9]{64}$/.test(asset.digest) ||
    !Number.isSafeInteger(asset.size) ||
    asset.size <= 0 ||
    asset.size > 2 * 1024 ** 2
  ) {
    throw new ReleaseError("integrity");
  }
  const bytes = await fetchBytesBounded(asset.browser_download_url, 10_000, 2 * 1024 ** 2, true);
  if (bytes.length !== asset.size || createHash("sha256").update(bytes).digest("hex") !== asset.digest.slice(7)) {
    throw new ReleaseError("integrity");
  }
  try {
    return JSON.parse(bytes.toString("utf8")) as ChannelsManifest;
  } catch {
    throw new ReleaseError("integrity");
  }
}

export function nightlyArchiveUrl(version: string) {
  if (!isNightlyHost(version)) throw new ReleaseError("integrity");
  return `${nightlyBase}builds/${version}/${archiveName(version)}`;
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

type NightlySource = ReleaseSource | "desktop-patch" | "standalone-patch";
// Interactive Desktop checks still offer the application. The signed patch path is independent.
export function selectNightlyRelease(value: unknown, current: string, source: NightlySource): Update | null {
  if (
    !isNightlyHost(current) ||
    !record(value) ||
    value.schema !== 1 ||
    value.channel !== "nightly" ||
    value.appId !== "dev.ramulus.desktop.nightly" ||
    typeof value.version !== "string" ||
    !isNightlyHost(value.version) ||
    typeof value.sha !== "string" ||
    !/^[a-f0-9]{40}$/.test(value.sha) ||
    !record(value.signing) ||
    value.signing.mac !== true ||
    typeof value.standalone !== "boolean" ||
    !Array.isArray(value.assets)
  )
    throw new ReleaseError("integrity");
  const { version } = value;
  if (compareReleases(version, current) <= 0) return null;
  if (Number(version.split("-nightly.")[1]) <= Number(current.split("-nightly.")[1]))
    throw new ReleaseError("integrity");
  if (source === "desktop" || source === "desktop-host") return { kind: "desktop", version };
  if (source === "standalone-patch" && (typeof value.summary !== "string" || value.summary.startsWith("[important] ")))
    return null;
  if (
    source === "desktop-patch" &&
    (value.desktopHostProtocol !== DESKTOP_HOST_PROTOCOL ||
      typeof value.summary !== "string" ||
      value.summary.startsWith("[important] "))
  )
    return null;
  if (!value.standalone) return null;
  const target = targetKey();
  if (!["linux-x64-gnu", "linux-arm64-gnu", "win32-x64", "darwin-x64", "darwin-arm64"].includes(target)) return null;
  const matches = value.assets.filter((file: unknown) => record(file) && file.name === archiveName(version));
  const file: unknown = matches[0];
  if (
    matches.length !== 1 ||
    !record(file) ||
    file.kind !== "host" ||
    file.target !== target ||
    file.url !== nightlyArchiveUrl(version) ||
    file.signing !== "not-applicable" ||
    typeof file.size !== "number" ||
    !Number.isSafeInteger(file.size) ||
    file.size <= 0 ||
    file.size > 1024 ** 3 ||
    typeof file.sha256 !== "string" ||
    !/^[a-f0-9]{64}$/.test(file.sha256)
  )
    throw new ReleaseError("integrity");
  return {
    kind: "download",
    version,
    asset: {
      version,
      size: file.size,
      digest: file.sha256,
      url: file.url,
      ...(source === "desktop-patch" ? { nightlyDesktopSha: value.sha } : {}),
    },
  };
}

export async function checkNightlyRelease(current: string, source: NightlySource) {
  const manifest = await fetchJsonBounded(`${nightlyBase}manifest.json`, 8_000, 512 * 1024);
  return selectNightlyRelease(manifest, current, source);
}

export async function checkRelease(current: string, source: ReleaseSource) {
  if (isNightlyHost(current)) return checkNightlyRelease(current, source);
  try {
    const manifest = (await fetchJsonBounded(channelsFeed, 8_000, 2 * 1024 ** 2)) as ChannelsManifest;
    return selectChannelRelease(manifest, current, source);
  } catch (error) {
    if (error instanceof ReleaseError && error.reason === "integrity") throw error;
    // Fall back to GitHub Releases when channels.json is unavailable or not yet deployed.
  }
  const feed = await fetchJsonBounded(releases, 15_000, 8 * 1024 ** 2);
  if (!Array.isArray(feed) || feed.length > 100) throw new ReleaseError("integrity");
  const fromRelease = await fetchReleaseChannelsAsset(feed as Release[], current);
  if (fromRelease) return selectChannelRelease(fromRelease, current, source);
  return selectRelease(feed as Release[], current, source);
}
