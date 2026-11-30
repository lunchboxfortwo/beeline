import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { publishedReleases, RELEASE_RECORD_ASSET } from './release-record.mjs';

export const NATIVE_FINGERPRINT_PATH = 'apps/mobile/native-fingerprint.json';
const platforms = ['android', 'ios'];
const sourceSha = /^[0-9a-f]{40}$/i;

export function numericRuntimeVersion(value) {
  if (!['number', 'string'].includes(typeof value) || !/^\d+$/.test(value)) return null;
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : null;
}

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 10_000 }).trim();
}

function gitFingerprint(cwd, sha) {
  if (!sourceSha.test(sha ?? '')) return null;
  try {
    return JSON.parse(git(cwd, 'show', `${sha}:${NATIVE_FINGERPRINT_PATH}`));
  } catch {
    return null; // Store metadata can still establish the runtime without the commit.
  }
}

function pinAt(record, platform) {
  return numericRuntimeVersion(record?.[platform]?.runtimeVersion ?? record?.runtimeVersion);
}

function nativeSources(record, platform, readFingerprint) {
  const native = record?.components?.['mobile-native'];
  // The beta source contains an iOS pin even though the release uploads only Android.
  const shippedPlatform = native?.sourceSha && !(platform === 'ios' && native.storeTrack === 'beta');
  const committed = shippedPlatform ? readFingerprint(native.sourceSha) : null;
  const entries = [...(record?.storeRuntime?.previouslyLive ?? []), ...(record?.storeRuntime?.builds ?? [])]
    .filter(entry => entry.platform === platform);
  return { committed, entries };
}

function fingerprintFromSources({ committed, entries }, platform, runtime, readFingerprint) {
  if (pinAt(committed, platform) === runtime && committed.fingerprints?.[platform]) {
    return committed.fingerprints[platform];
  }
  for (const entry of entries.toReversed()) {
    if (numericRuntimeVersion(entry.runtimeVersion) !== runtime) continue;
    const sha = entry.evidence?.match(/\(([a-f0-9]{40})\)\s*$/i)?.[1];
    if (!sha) continue;
    const built = readFingerprint(sha);
    if (pinAt(built, platform) === runtime && built.fingerprints?.[platform]) return built.fingerprints[platform];
  }
  return undefined;
}

export function shippedRuntimesFromRecord(record, readFingerprint) {
  return Object.fromEntries(platforms.map(platform => {
    const sources = nativeSources(record, platform, readFingerprint);
    const pins = [pinAt(sources.committed, platform), ...sources.entries.map(entry => numericRuntimeVersion(entry.runtimeVersion))];
    const highest = Math.max(...pins.filter(pin => pin !== null));
    if (!Number.isFinite(highest)) throw new Error(`Release record has no shipped ${platform} runtime.`);
    const fingerprint = fingerprintFromSources(sources, platform, highest, readFingerprint);
    return [platform, { runtimeVersion: String(highest), fingerprint }];
  }));
}

async function githubJson(fetchImpl, url, headers) {
  const response = await fetchImpl(url, { headers, signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error(`GitHub returned HTTP ${response.status} for ${url}`);
  return response.json();
}

export async function readPublishedNativeRecord({ repository, token, fetchImpl = fetch, version }) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository ?? '')) throw new Error('Set GITHUB_REPOSITORY or use a GitHub origin.');
  const api = `https://api.github.com/repos/${repository}/releases`;
  const auth = token ? { Authorization: `Bearer ${token}` } : {};
  const headers = { ...auth, Accept: 'application/vnd.github+json' };
  const releases = version
    ? [await githubJson(fetchImpl, `${api}/tags/${encodeURIComponent(version)}`, headers)]
    : await githubJson(fetchImpl, `${api}?per_page=20`, headers);
  const release = publishedReleases(releases, 'next').find(entry =>
    (!version || entry.tag_name === version) && entry.assets?.some(asset => asset.name === RELEASE_RECORD_ASSET));
  if (!release) throw new Error(version ? `No published release.json for ${version}.` : 'No published GitHub release carries release.json.');
  const asset = release.assets.find(entry => entry.name === RELEASE_RECORD_ASSET);
  const url = token ? `${api}/assets/${asset.id}` : asset.browser_download_url;
  const record = await githubJson(fetchImpl, url, { ...auth, Accept: 'application/octet-stream' });
  if (record?.version !== release.tag_name) throw new Error(`The release.json asset does not describe ${release.tag_name}.`);
  return record;
}

async function findPublishedIosFingerprint(record, runtime, readPublished, readFingerprint) {
  const seen = new Set([record.version]);
  // A record can retain the observed iOS runtime after losing its source evidence.
  // Follow the published release chain until that same runtime has a proven source.
  while (record.supersedes?.version) {
    const { version, sourceSha: expectedSha } = record.supersedes;
    if (seen.has(version)) throw new Error(`Published release history repeats ${version}.`);
    seen.add(version);
    record = await readPublished(version);
    if (record.sourceSha !== expectedSha) throw new Error(`Published release ${version} has a different source commit.`);
    const sources = nativeSources(record, 'ios', readFingerprint);
    const fingerprint = fingerprintFromSources(sources, 'ios', Number(runtime), readFingerprint);
    if (fingerprint) return fingerprint;
  }
  throw new Error(`No published source could verify shipped ios.runtimeVersion "${runtime}".`);
}

export async function readShippedRuntimes({ cwd, recordPath, env = process.env, fetchImpl = fetch } = {}) {
  try {
    let repository = env.GITHUB_REPOSITORY;
    const readPublished = version => {
      repository ||= git(cwd, 'remote', 'get-url', 'origin')
        .match(/^(?:https:\/\/github\.com\/|(?:ssh:\/\/)?git@github\.com[:/])([^/]+\/[^/]+?)(?:\.git)?$/i)?.[1];
      return readPublishedNativeRecord({ repository, token: env.GH_TOKEN || env.GITHUB_TOKEN, fetchImpl, version });
    };
    const record = recordPath ? JSON.parse(readFileSync(recordPath, 'utf8')) : await readPublished();
    const readFingerprint = sha => gitFingerprint(cwd, sha);
    const shipped = shippedRuntimesFromRecord(record, readFingerprint);
    if (!shipped.ios.fingerprint && record.components?.['mobile-native']?.storeTrack === 'beta') {
      shipped.ios.fingerprint = await findPublishedIosFingerprint(record, shipped.ios.runtimeVersion, readPublished, readFingerprint);
    }
    return shipped;
  } catch (error) {
    const guidance = recordPath ? `Check ${recordPath} and its source commits.` : 'Check GitHub access or pass --shipped <release.json>.';
    throw new Error(`Cannot resolve shipped store runtimes: ${error.message} ${guidance}`, { cause: error });
  }
}
