import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { repackHelperPackage, smokeHelperPackage } from './smoke-helper-package.mjs';
import { publishDesktopR2 } from './desktop-r2.mjs';
import { verifyWebExportIdentity } from './verify-web-deployment.mjs';
import { verifyDesktopUpdateManifest } from './desktop-update.mjs';
import { stageStableHelpers } from './promotion-helper.mjs';

export async function preparePromotion(directory, next, stable, put) {
  const source = join(directory, 'candidate');
  const mobile = join(source, 'apps/mobile');
  const env = { ...process.env, RELEASE_SHA: next.sourceSha, RELEASE_VERSION: stable,
    EXPO_PUBLIC_BEELINE_RELEASE_SHA: next.sourceSha, EXPO_PUBLIC_BEELINE_RELEASE_VERSION: stable,
    WEB_DEPLOYMENT_JSON: join(directory, 'web-deployment.json') };
  const run = (command, args, cwd = source, inputs = {}) =>
    execFileSync(command, args, { cwd, env: { ...env, ...inputs }, stdio: 'inherit' });
  run('git', ['worktree', 'add', '--detach', source, next.sourceSha], process.cwd());
  const candidate = next.version.slice(1);
  const number = stable.slice(1);
  const assets = join(directory, 'assets');
  mkdirSync(assets, { recursive: true });
  run('gh', ['release', 'download', next.version, '--pattern', 'Beeline-*',
    '--dir', assets]);
  const original = join(assets, `usebeeline-${candidate}.tgz`);
  const registry = await fetch(`https://registry.npmjs.org/usebeeline/${candidate}`);
  const digest = path => 'sha512-' + createHash('sha512').update(readFileSync(path)).digest('base64');
  if (!registry.ok) throw new Error('Candidate npm version is unavailable');
  const { dist } = await registry.json();
  const download = await fetch(dist.tarball);
  if (!download.ok) throw new Error('Candidate npm tarball is unavailable');
  writeFileSync(original, Buffer.from(await download.arrayBuffer()));
  if (dist.integrity !== digest(original)) throw new Error('Candidate npm tarball failed its integrity check');
  const tarball = repackHelperPackage(original, candidate, number, directory);
  smokeHelperPackage(tarball, number, { readme: join(source, 'README.md') });
  const checksum = tarball + '.sha256';
  writeFileSync(checksum, createHash('sha256').update(readFileSync(tarball)).digest('hex') + '\n');
  const integrity = digest(tarball);
  const published = await fetch(`https://registry.npmjs.org/usebeeline/${number}`);
  if (published.status !== 404 && (!published.ok || (await published.json()).dist?.integrity !== integrity)) {
    throw new Error(`Cannot reuse npm version ${number}: stable tarball integrity is unconfirmed`);
  }
  const helpers = await stageStableHelpers(join(directory, 'helpers'), next.version, stable, next.sourceSha, put);
  const desktopManifest = join(assets, 'Beeline-latest.json');
  const desktop = await publishDesktopR2({ directory: assets, manifestPath: desktopManifest, output: desktopManifest, tag: stable });
  const served = await fetch(`https://downloads.usebeeline.app/${stable}/Beeline-latest.json`, { cache: 'no-store' });
  if (!served.ok) throw new Error('Stable desktop update manifest is unavailable');
  verifyDesktopUpdateManifest(await served.json(), desktop);
  const desktopFiles = readdirSync(assets).filter(name => name.startsWith('Beeline-'));

  run('bash', ['packages/scripts/npm-ci-timed.sh']);
  for (const pkg of ['@beeline/nostr', '@beeline/api-contract', '@beeline/design-tokens']) run('npm', ['run', 'build', '-w', pkg]);
  const web = join(import.meta.dirname, 'release-steps/web-app-leg.sh');
  run('bash', [web, 'step0'], mobile);
  run('npm', ['run', 'eas-build-post-install'], mobile);
  run('bash', [web, 'step1', '--clear'], mobile, { NODE_ENV: 'production' });
  await verifyWebExportIdentity(join(mobile, 'dist'), stable, next.sourceSha);
  for (const step of ['step2', 'step3', 'step4', 'step5', 'step6']) {
    run('bash', [web, step], ['step2', 'step5'].includes(step) ? mobile : source);
  }
  const phone = next.components['mobile-ota'];
  if (!phone.otaTargets?.length || !phone.otaBranch) throw new Error('Missing candidate OTA targets');
  const targets = phone.otaTargets.map(key => {
    const [platform, runtimeVersion] = key.split('@');
    return { platform, runtimeVersion };
  });
  const plan = join(directory, 'ota-targets.json');
  writeFileSync(plan, JSON.stringify({ targets }));
  const branch = `release-${stable}`;
  const ota = join(import.meta.dirname, '../../apps/mobile/scripts/ota-release.mjs');
  run('node', [ota, 'verify-branch', '--sha', phone.sourceSha, '--branch', phone.otaBranch, '--targets', plan], mobile);
  run('node', [ota, 'stage', '--sha', next.sourceSha, '--branch', branch, '--release-version', stable, '--targets', plan],
    mobile, { NODE_PATH: join(mobile, 'node_modules') });
  const webDeployment = JSON.parse(readFileSync(env.WEB_DEPLOYMENT_JSON, 'utf8')).identifier;
  if (!webDeployment) throw new Error('Missing stable web deployment');
  return { helpers, branch, webDeployment, tarball, npmExists: published.ok, files: [...desktopFiles.map(file => join(assets, file)), checksum] };
}
