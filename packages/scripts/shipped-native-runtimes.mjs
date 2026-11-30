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

export function shippedRuntimesFromRecord(record, readFingerprint) {
  const native = record?.components?.['mobile-native'];
  const committed = native?.sourceSha ? readFingerprint(native.sourceSha) : null;
  const builds = record?.storeRuntime?.builds ?? [];
  const live = record?.storeRuntime?.previouslyLive ?? [];
  return Object.fromEntries(platforms.map(platform => {
    // Unified release uploads Android only on the beta track. Its source also
    // contains iOS's current pin, which may still be waiting for a store build.
    const nativePin = platform === 'ios' && native?.storeTrack === 'beta' ? null : pinAt(committed, platform);
    const pins = [nativePin, ...[...builds, ...live]
      .filter(entry => entry.platform === platform)
      .map(entry => numericRuntimeVersion(entry.runtimeVersion))];
    const highest = Math.max(...pins.filter(pin => pin !== null));
    if (!Number.isFinite(highest)) throw new Error(`Release record has no shipped ${platform} runtime.`);

    let fingerprint = highest === nativePin ? committed.fingerprints?.[platform] : undefined;
    if (!fingerprint) {
      for (const build of builds.toReversed()) {
        if (build.platform !== platform || numericRuntimeVersion(build.runtimeVersion) !== highest) continue;
        const sha = build.evidence?.match(/\(([a-f0-9]{40})\)\s*$/i)?.[1];
        if (!sha) continue;
        const built = readFingerprint(sha);
        if (pinAt(built, platform) !== highest) continue;
        fingerprint = built.fingerprints?.[platform];
        if (fingerprint) break;
      }
    }
    return [platform, { runtimeVersion: String(highest), fingerprint }];
  }));
}

async function githubJson(fetchImpl, url, headers) {
  const response = await fetchImpl(url, { headers, signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error(`GitHub returned HTTP ${response.status} for ${url}`);
  return response.json();
}

export async function readPublishedNativeRecord({ repository, token, fetchImpl = fetch }) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository ?? '')) throw new Error('Set GITHUB_REPOSITORY or use a GitHub origin.');
  const api = `https://api.github.com/repos/${repository}/releases`;
  const auth = token ? { Authorization: `Bearer ${token}` } : {};
  const releases = await githubJson(fetchImpl, `${api}?per_page=20`, { ...auth, Accept: 'application/vnd.github+json' });
  const release = publishedReleases(releases, 'next').find(entry => entry.assets?.some(asset => asset.name === RELEASE_RECORD_ASSET));
  if (!release) throw new Error('No published GitHub release carries release.json.');
  const asset = release.assets.find(entry => entry.name === RELEASE_RECORD_ASSET);
  const url = token ? `${api}/assets/${asset.id}` : asset.browser_download_url;
  const record = await githubJson(fetchImpl, url, { ...auth, Accept: 'application/octet-stream' });
  if (record?.version !== release.tag_name) throw new Error(`The release.json asset does not describe ${release.tag_name}.`);
  return record;
}

export async function readShippedRuntimes({ cwd, recordPath } = {}) {
  try {
    const record = recordPath ? JSON.parse(readFileSync(recordPath, 'utf8')) : await readPublishedNativeRecord({
      repository: process.env.GITHUB_REPOSITORY || git(cwd, 'remote', 'get-url', 'origin')
        .match(/^(?:https:\/\/github\.com\/|(?:ssh:\/\/)?git@github\.com[:/])([^/]+\/[^/]+?)(?:\.git)?$/i)?.[1],
      token: process.env.GH_TOKEN || process.env.GITHUB_TOKEN,
    });
    return shippedRuntimesFromRecord(record, sha => gitFingerprint(cwd, sha));
  } catch (error) {
    const guidance = recordPath ? `Check ${recordPath} and its source commits.` : 'Check GitHub access or pass --shipped <release.json>.';
    throw new Error(`Cannot resolve shipped store runtimes: ${error.message} ${guidance}`, { cause: error });
  }
}
