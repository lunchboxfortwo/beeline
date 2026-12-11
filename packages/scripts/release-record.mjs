#!/usr/bin/env node
// The release pipeline's only memory is the permanent GitHub Release.
//
// Each published release carries one small `release.json` asset, written once
// when the release is published: per-component source commits, the server
// image, the phone OTA branch, the desktop updater counter and the store
// builds this pipeline uploaded. The next release reads the newest published
// release; rollbacks read it to find where to return. No Actions artifact,
// cache or run lookup carries state between jobs or runs.
import { releaseChannel } from './release-channel.mjs';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

export const RELEASE_RECORD_ASSET = 'release.json';
export const PROMOTION_RECORD_ASSET = 'promotion.json';
export const LEGACY_OTA_BRANCH = 'production';
const COMPONENTS = ['server', 'helper', 'mobile-ota', 'mobile-native', 'desktop', 'website'];
const VERSION = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-rc\.([1-9]\d*))?$/;
export const RELEASE_FLOOR = 'v0.3.0';
const SHA = /^[0-9a-f]{40}$/;

function fail(message) {
  throw new Error(message);
}

export function compareVersions(left, right) {
  const a = VERSION.exec(left);
  const b = VERSION.exec(right);
  if (!a || !b) fail(`cannot compare release versions ${left} and ${right}`);
  for (let index = 1; index <= 3; index += 1) {
    const difference = Number(a[index]) - Number(b[index]);
    if (difference) return difference;
  }
  if (a[4] === b[4]) return 0;
  if (!a[4]) return 1;
  if (!b[4]) return -1;
  return Number(a[4]) - Number(b[4]);
}

export function highestReleaseVersion(versions) {
  return versions.reduce((highest, version) =>
    VERSION.test(version ?? '') && compareVersions(version, highest) > 0 ? version : highest, 'v0.0.0');
}

/** Final and rc releases, newest version first. Rolling channels are ignored. */
export function versionedReleases(releases) {
  return releases
    .filter((release) => VERSION.test(release.tag_name ?? ''))
    .sort((left, right) => compareVersions(right.tag_name, left.tag_name));
}

/**
 * Published final and rc releases, most recently published first. Publication
 * order identifies the delivered record. Version allocation separately considers
 * every occupied tag so a later publication cannot move the release line back.
 */
export function publishedReleases(releases, channel = 'latest') {
  return releases
    .filter((release) => VERSION.test(release.tag_name ?? '') && !release.draft && (channel === 'next' || !release.prerelease))
    .sort((left, right) => String(right.published_at ?? '').localeCompare(String(left.published_at ?? '')));
}

export function latestPublished(releases, channel = 'latest') {
  return publishedReleases(releases, channel)[0] ?? null;
}

/**
 * A record for a release published before release.json existed. Every
 * component is treated as shipped at that release's commit; the phone OTA was
 * served from the fixed `production` branch.
 */
export function migrationRecord({ version, sourceSha, desktopVersion }) {
  if (!VERSION.test(version ?? '')) fail(`invalid migrated release version: ${version}`);
  if (!SHA.test(sourceSha ?? '')) fail(`invalid migrated release sha: ${sourceSha}`);
  const components = Object.fromEntries(COMPONENTS.map((component) => [component, {
    state: 'carried', selected: false, version, sourceSha,
    artifactRef: `${component}-${version}-${sourceSha}`,
    ...(component === 'desktop' && desktopVersion ? { desktopVersion } : {}),
    ...(component === 'mobile-ota' ? { otaBranch: LEGACY_OTA_BRANCH } : {}),
  }]));
  return {
    schemaVersion: 2, version, sourceSha, state: 'delivered', migrated: true,
    plan: { selected: [], carried: [...COMPONENTS] },
    components, delivery: { state: 'success' },
  };
}

/** Reserve rc counters for the next candidate. */
export function assignReleaseVersion({ releases, previous, sha, requestedVersion = '', channel = 'next', occupiedVersions = [] }) {
  if (channel !== 'next') fail('Only next builds allocate a version');
  if (!SHA.test(sha ?? '')) fail(`invalid release sha: ${sha}`);
  const versioned = versionedReleases(releases);
  const commitOf = (release) => release.sourceSha ?? (SHA.test(release.target_commitish ?? '') ? release.target_commitish : null);
  const reserve = (version, reason) => {
    const existing = versioned.find(release => release.tag_name === version);
    if (existing && commitOf(existing) !== sha)
      fail(`${version} is a release of ${commitOf(existing) ?? 'another commit'}, not ${sha}`);
    return { version, reason: existing ? 'existing-identity' : reason };
  };
  const highest = highestReleaseVersion([previous?.version, ...occupiedVersions,
    ...versioned.filter(item => !item.draft).map(item => item.tag_name)]);
  if (requestedVersion) {
    if (!VERSION.exec(requestedVersion)?.[4]) fail(`next requires an rc release version: ${requestedVersion}`);
    if (compareVersions(requestedVersion, `${RELEASE_FLOOR}-rc.1`) < 0 || compareVersions(requestedVersion, highest) < 0) {
      fail(`requested candidate is below the current version line: ${requestedVersion}`);
    }
    const existing = versioned.find(release => release.tag_name === requestedVersion);
    if (!existing || commitOf(existing) === sha) return reserve(requestedVersion, 'requested');
    if (!existing.draft) return reserve(requestedVersion, 'requested');
    console.error(`::warning::${requestedVersion} is an abandoned draft of another commit; assigning a fresh rc instead`);
  }
  if (previous && !VERSION.test(previous.version)) fail(`invalid previous release version: ${previous.version}`);
  const floor = VERSION.exec(highest);
  const promoted = previous?.version === highest && previous.channel === 'latest';
  const patch = Number(floor[3]) + (floor[4] && !promoted ? 0 : 1);
  let base = `v${floor[1]}.${floor[2]}.${patch}`;
  if (compareVersions(base, RELEASE_FLOOR) < 0) base = RELEASE_FLOOR;
  if (previous?.sourceSha === sha && previous.channel === 'next' && previous.version === highest && previous.version.startsWith(`${base}-rc.`))
    return { version: previous.version, reason: 'already-published' };
  // A final draft may already have published npm bytes. New source must use
  // the next free final identity; retrying its rc/promotion keeps the old one.
  const reserved = new Set([...versioned.map(release => release.tag_name), ...occupiedVersions]);
  while (reserved.has(base)) {
    const [, major, minor, currentPatch] = VERSION.exec(base);
    base = `v${major}.${minor}.${Number(currentPatch) + 1}`;
  }
  const candidates = versioned.filter(release => release.tag_name.startsWith(`${base}-rc.`));
  const draft = candidates.find(release => release.draft && commitOf(release) === sha && compareVersions(release.tag_name, previous?.version ?? 'v0.0.0') > 0);
  if (draft) return { version: draft.tag_name, reason: 'resume-draft' };
  const previousCounter = highest.startsWith(`${base}-rc.`) ? Number(floor[4]) : 0;
  const counter = Math.max(previousCounter, ...candidates.map(release => Number(VERSION.exec(release.tag_name)[4])),
    ...occupiedVersions.filter(version => version.startsWith(`${base}-rc.`)).map(version => Number(VERSION.exec(version)?.[4] ?? 0))) + 1;
  return { version: `${base}-rc.${counter}`, reason: 'next' };
}

/** Drafts left behind by attempts this published release supersedes. */
export function staleDrafts(releases, publishedVersion) {
  return versionedReleases(releases).filter((release) =>
    release.draft && compareVersions(release.tag_name, publishedVersion) < 0);
}

/**
 * Where a phone rollback returns. The record is the newest published
 * release; `currentBranch` is what the production channel serves now.
 */
export function otaRollbackTarget({ record, currentBranch, explicitBranch = '' }) {
  if (explicitBranch) return { branch: explicitBranch, reason: 'explicit' };
  const ota = record?.components?.['mobile-ota'];
  if (!ota?.otaBranch) fail('the newest release record names no OTA branch; pass an explicit branch');
  if (!currentBranch) fail('cannot read the production channel');
  if (currentBranch === ota.otaBranch) {
    if (!ota.previousOtaBranch) fail(`${record.version} records no earlier OTA branch; pass an explicit branch`);
    return { branch: ota.previousOtaBranch, reason: `${record.version} is live; return to the release before it` };
  }
  if (currentBranch === ota.previousOtaBranch) {
    return { branch: currentBranch, reason: 'already rolled back', noop: true };
  }
  // A newer attempt promoted its own branch and then failed elsewhere: return
  // to the newest published release.
  return { branch: ota.otaBranch, reason: `${currentBranch} is not a published release; return to ${record.version}` };
}

const imageTag = (image) => String(image ?? '').replace(/@sha256:[0-9a-f]+$/, '');

/** Where a server rollback returns, from the Fly Machines' current images. */
export function serverRollbackImage({ record, machineImages, explicitImage = '' }) {
  if (explicitImage) {
    if (!explicitImage.startsWith('registry.fly.io/')) fail('server image must be a registry.fly.io ref');
    return { image: explicitImage, reason: 'explicit' };
  }
  const server = record?.components?.server;
  if (!server?.imageRef) fail('the newest release record names no server image; pass image_ref explicitly');
  const current = [...new Set(machineImages.map(imageTag))];
  if (current.length !== 1) return { image: server.imageRef, reason: `fleet is split (${current.join(', ')}); finish on ${record.version}` };
  if (current[0] === imageTag(server.imageRef)) {
    if (!server.previousImageRef) fail(`${record.version} records no earlier server image; pass image_ref explicitly`);
    return { image: server.previousImageRef, reason: `${record.version} is live; return to the image before it` };
  }
  if (current[0] === imageTag(server.previousImageRef)) return { image: current[0], reason: 'already rolled back', noop: true };
  return { image: server.imageRef, reason: `${current[0]} is not a published release; return to ${record.version}` };
}

function gh(args, { binary = false } = {}) {
  return execFileSync('gh', args, {
    encoding: binary ? 'buffer' : 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 60_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

// Newest releases come first. The next tag is derived from the newest
// published release, so older pages cannot change it.
export function releaseIdentityReads() {
  return ['releases?per_page=100'];
}

export function listReleasePage(readPage) {
  const page = readPage(releaseIdentityReads()[0]);
  if (!Array.isArray(page)) fail('release list was not a page of releases');
  return page;
}

/** Workflow-run clock, one release page, baseline record, and one draft create, before any older asset reads. */
export function releaseStartRestCallCount() {
  return releaseIdentityReads().length + 3;
}

function listReleases(repository) {
  return recoverLocalReleases(repository, JSON.parse(gh(['api', '--paginate', '--slurp', `repos/${repository}/releases?per_page=100`])).flat());
}

export function listIdentityReleases(repository) {
  return recoverLocalReleases(repository, listReleasePage(endpoint => JSON.parse(gh(['api', `repos/${repository}/${endpoint}`]))));
}

/** A tag is only a discovery hint: the API must confirm the actual release. */
export function recoverTaggedReleases(tags, readRelease) {
  const releases = [];
  // Match the normal identity page's bound. Tags arrive in creation order,
  // never semver order: the older v0.2 line must not outrank current v0.1.
  for (const tag of [...new Set(tags)].filter(tag => VERSION.test(tag)).slice(0, 100)) {
    const release = readRelease(tag);
    if (!release) continue; // A tag alone is not proof of successful publication.
    if (release.tag_name !== tag) fail(`release lookup for ${tag} returned another identity`);
    releases.push(release);
  }
  if (!latestPublished(releases, 'next')) fail('no published release could be recovered from local git tags');
  return releases;
}

function recoverLocalReleases(repository, releases) {
  if (releases.length || process.env.BEELINE_LOCAL_RELEASE !== 'true') return releases;
  const tags = execFileSync('git', ['for-each-ref', '--sort=-creatordate', '--format=%(refname:short)', 'refs/tags'], { encoding: 'utf8' }).trim().split('\n');
  const recovered = recoverTaggedReleases(tags, tag => {
    try { return JSON.parse(gh(['api', `repos/${repository}/releases/tags/${tag}`])); }
    catch (error) {
      if (/HTTP 404/.test(String(error.stderr))) return null;
      throw error;
    }
  });
  console.error(`Recovered ${recovered.length} releases through git tags and direct release lookups (release listing is empty).`);
  return recovered;
}

export function downloadAsset(repository, release, name) {
  const asset = release.assets?.find((candidate) => candidate.name === name);
  return asset ? downloadAssetById(repository, asset.id) : null;
}

function downloadAssetById(repository, id) {
  return gh(['api', '-H', 'Accept: application/octet-stream', `repos/${repository}/releases/assets/${id}`], { binary: true });
}

function mergeStoreBuilds(recordedBuilds, publishedBuilds) {
  const merged = new Map();
  const hasSource = build => /\([a-f0-9]{40}\)\s*$/i.test(build.evidence ?? '');
  for (const build of [...recordedBuilds, ...publishedBuilds]) {
    const key = JSON.stringify([build.platform, String(build.buildNumber)]);
    const recorded = merged.get(key);
    if (!recorded) merged.set(key, build);
    else if (String(recorded.runtimeVersion) === String(build.runtimeVersion) && !hasSource(recorded) && hasSource(build))
      merged.set(key, { ...recorded, evidence: build.evidence });
  }
  return [...merged.values()];
}

function commitOfTag(repository, tag) {
  return gh(['api', `repos/${repository}/commits/${tag}`, '--jq', '.sha']).trim();
}

function readRecordAsset(repository, release, candidate) {
  const promotion = !candidate && !release.prerelease && VERSION.exec(release.tag_name)?.[4]
    ? release.assets?.find(asset => asset.name === PROMOTION_RECORD_ASSET) : null;
  const asset = promotion ?? release.assets?.find(asset => asset.name === RELEASE_RECORD_ASSET);
  if (!asset) return null;
  const record = JSON.parse(downloadAssetById(repository, asset.id).toString('utf8'));
  if (record.version !== release.tag_name) fail(`${release.tag_name} carries a release.json for ${record.version}`);
  return { record, assetId: asset.id };
}

/** The newest published release's record, or a migration record for it. */
export function readPublishedRecord(repository, releases = listReleases(repository), channel = 'latest', { candidate = false } = {}) {
  const release = latestPublished(releases, channel);
  if (!release) return null;
  const asset = readRecordAsset(repository, release, candidate);
  if (asset) return asset.record;
  const manifest = downloadAsset(repository, release, 'Beeline-latest.json');
  return migrationRecord({
    version: release.tag_name,
    sourceSha: commitOfTag(repository, release.tag_name),
    desktopVersion: manifest ? JSON.parse(manifest.toString('utf8')).version : undefined,
  });
}

function mergePublishedStoreEvidence(record, builds) {
  record.storeRuntime = { ...record.storeRuntime, builds: mergeStoreBuilds(record.storeRuntime?.builds ?? [], builds) };
}

function pinStoreEvidence(repository, releases, channel, previous) {
  if (!previous) return 'none';
  for (const release of publishedReleases(releases, channel).slice(1)) {
    const asset = readRecordAsset(repository, release, false);
    const builds = asset?.record.storeRuntime?.builds;
    if (!Array.isArray(builds) || !builds.length) continue;
    mergePublishedStoreEvidence(previous, builds);
    return String(asset.assetId);
  }
  return 'none';
}

function restoreStoreEvidence(repository, record, assetId) {
  if (assetId === 'none') return;
  if (!/^[1-9]\d*$/.test(assetId)) fail('invalid or missing store evidence asset ID');
  const evidence = JSON.parse(downloadAssetById(repository, assetId).toString('utf8'));
  const builds = evidence.storeRuntime?.builds;
  if (!Array.isArray(builds) || !builds.length) fail('pinned release asset has no store build evidence');
  mergePublishedStoreEvidence(record, builds);
}

function options(argv) {
  const parsed = { _: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (!value.startsWith('--')) parsed._.push(value);
    else parsed[value.slice(2)] = argv[++index] ?? '';
  }
  return parsed;
}

function write(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function main(argv) {
  const args = options(argv);
  const repository = args.repository ?? process.env.GITHUB_REPOSITORY;
  const command = args._[0];
  if (command === 'identity') {
    // One page of the newest releases. Writes the previous record and prints
    // the identity this dispatch uses.
    const releases = listIdentityReleases(repository).map((release) =>
      (!release.draft && release.tag_name === args.requested && VERSION.test(release.tag_name))
        ? { ...release, sourceSha: commitOfTag(repository, release.tag_name) } : release);
    const channel = releaseChannel(args.channel);
    if (channel === 'next' && args.requested && releases.some(release =>
      release.tag_name === args.requested && !release.draft && !release.prerelease))
      fail('next cannot reuse a published latest identity');
    const previous = readPublishedRecord(repository, releases, channel);
    // The same bounded page drives identity and store evidence discovery.
    const storeEvidenceAsset = pinStoreEvidence(repository, releases, channel, previous);
    const sha = args.sha;
    if (previous) write(args.previous, previous);
    const { version, reason } = assignReleaseVersion({ releases, previous, sha, requestedVersion: args.requested ?? '', channel,
      occupiedVersions: [...execFileSync('git', ['tag', '--list', 'v*'], { encoding: 'utf8' }).trim().split('\n'),
        ...JSON.parse(process.env.BEELINE_LOCAL_OTA_VERSIONS || '[]')] });
    const draft = versionedReleases(releases).find((release) => release.tag_name === version);
    console.error(`release identity ${version}@${sha}: ${reason}${previous ? ` (previous ${previous.version}${previous.migrated ? ', migrated' : ''})` : ''}`);
    process.stdout.write(`version=${version}\nrelease_sha=${sha}\nreason=${reason}\nhas_release=${draft ? 'true' : 'false'}\nstore_evidence_asset=${storeEvidenceAsset}\n`);
    return;
  }
  if (command === 'previous') {
    const candidate = args['rc-only'] === 'true';
    const releases = candidate ? listReleases(repository).filter(release => VERSION.exec(release.tag_name ?? '')?.[4]) : undefined;
    const record = readPublishedRecord(repository, releases, args.channel ?? 'latest', { candidate });
    if (!record) fail('no published release exists');
    if (args['store-evidence-asset'] !== undefined) restoreStoreEvidence(repository, record, args['store-evidence-asset']);
    write(args.output, record);
    process.stdout.write(`version=${record.version}\n`);
    return;
  }
  if (command === 'for-run') {
    // The record a given release run published, if it published one.
    const runId = Number(args['run-id']);
    for (const release of publishedReleases(listReleases(repository), 'next').slice(0, 10)) {
      const bytes = downloadAsset(repository, release, RELEASE_RECORD_ASSET);
      const record = bytes ? JSON.parse(bytes.toString('utf8')) : null;
      if (record?.runId === runId) {
        write(args.output, record);
        process.stdout.write(`version=${record.version}\n`);
        return;
      }
    }
    fail(`no published release record came from run ${runId}`);
  }
  if (command === 'stale-drafts') {
    for (const release of staleDrafts(listReleases(repository), args.version)) process.stdout.write(`${release.tag_name}\n`);
    return;
  }
  if (command === 'ota-rollback-target') {
    const record = JSON.parse(readFileSync(args.record, 'utf8'));
    const target = otaRollbackTarget({ record, currentBranch: args.current, explicitBranch: args.explicit ?? '' });
    process.stdout.write(`branch=${target.branch}\nnoop=${target.noop === true}\nreason=${target.reason}\n`);
    return;
  }
  if (command === 'server-rollback-image') {
    const record = args.record ? JSON.parse(readFileSync(args.record, 'utf8')) : null;
    const machines = JSON.parse(readFileSync(args.machines, 'utf8'));
    const target = serverRollbackImage({
      record, explicitImage: args.explicit ?? '',
      machineImages: machines.map((machine) => machine.imageRef ?? machine.config?.image),
    });
    process.stdout.write(`image=${target.image}\nnoop=${target.noop === true}\nreason=${target.reason}\n`);
    return;
  }
  fail('Usage: release-record.mjs <identity|previous|for-run|stale-drafts|ota-rollback-target|server-rollback-image>');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
