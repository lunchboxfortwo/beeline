import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { validateBundleDirectory } from './pages-site.mjs';
import { verifyPagesUpdate } from './verify-pages-update.mjs';

const origin = 'https://downloads.usebeeline.app/dl/releases';

export async function stageStableHelpers(directory, candidate, stable, sourceSha, put, fetchImpl = fetch) {
  await mkdir(directory, { recursive: true });
  async function download(name) {
    const response = await fetchImpl(`${origin}/${candidate}/${name}`, { redirect: 'error' });
    if (!response.ok) throw new Error(`Downloading candidate helper ${name}: HTTP ${response.status}`);
    await writeFile(join(directory, name), Buffer.from(await response.arrayBuffer()));
  }
  await download('manifest.json');
  const manifestPath = join(directory, 'manifest.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  for (const [platform, bundle] of Object.entries(manifest.bundles)) {
    if (!['linux-x64', 'darwin-arm64', 'darwin-x64'].includes(platform) || bundle.file !== `beeline-${platform}.tar.gz`) {
      throw new Error('Unexpected candidate helper archive');
    }
    await download(bundle.file);
    await download(bundle.file + '.sha256');
  }
  if (manifest.recovery) {
    await download('beeline-bootstrap.mjs');
    await download('beeline-bootstrap.mjs.sha256');
  }
  await validateBundleDirectory(directory, { expectedVersion: candidate, expectedSha: sourceSha });
  for (const bundle of Object.values(manifest.bundles)) {
    const archive = join(directory, bundle.file);
    const staging = await mkdtemp(join(directory, 'bundle-'));
    execFileSync('tar', ['-xzf', archive, '-C', staging]);
    const identity = join(staging, 'lib/beeline/bundle.json');
    const original = await readFile(identity, 'utf8');
    const metadata = JSON.parse(original);
    if (metadata.commit !== bundle.commit || metadata.version !== bundle.version) {
      throw new Error(`Candidate identity mismatch inside ${bundle.file}`);
    }
    const updated = original.replace(/("version"\s*:\s*)"[^"]+"/, '$1' + JSON.stringify(stable));
    if (JSON.parse(updated).version !== stable) throw new Error('Missing helper version field');
    await writeFile(identity, updated);
    execFileSync('tar', ['--sort=name', '--mtime=@0', '--owner=0', '--group=0', '--numeric-owner', '-czf', archive, '-C', staging, '--', ...(await readdir(staging)).sort()]);
    const bytes = await readFile(archive);
    if (bundle.carriedFrom) bundle.repackedFrom = { version: bundle.version, sha256: bundle.sha256 };
    bundle.sha256 = createHash('sha256').update(bytes).digest('hex');
    bundle.bytes = bytes.length;
    bundle.version = stable;
    await writeFile(archive + '.sha256', `${bundle.sha256}  ${bundle.file}\n`);
  }
  manifest.version = stable;
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
  const { files } = await validateBundleDirectory(directory, { expectedVersion: stable, expectedSha: sourceSha });
  for (const file of [...files, 'manifest.json']) await put(`dl/releases/${stable}`, file, join(directory, file));
  await verifyPagesUpdate({ manifestUrl: `${origin}/${stable}/manifest.json`, expectedManifest: manifest, workDir: join(directory, 'proof') });
  return manifest;
}
