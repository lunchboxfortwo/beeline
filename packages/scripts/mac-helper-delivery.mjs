import { pathToFileURL } from 'node:url';
import { deliverMacBuild, runMacDelivery } from './mac-build-delivery.mjs';

export async function deliverMacHelper({ inputs, ...options }) {
  const { release_sha: sha, release_version: version } = inputs;
  if (!/^[a-f0-9]{40}$/i.test(sha) || !/^[a-z0-9.-]+$/i.test(version ?? '')) {
    throw new Error('Mac helper delivery requires an immutable source SHA and a valid release version');
  }
  const { run, job } = await deliverMacBuild({
    ...options, inputs,
    workflow: 'mac-helpers.yml',
    jobName: 'HELPER BUILD (darwin-arm64)',
    buildName: 'Mac helper',
    hostedRunner: 'macos-15',
  });
  if (run.conclusion !== 'success' || job?.conclusion !== 'success') {
    throw new Error(`Mac helper build failed on GitHub: ${job?.html_url ?? run.html_url}`);
  }
  return { run_id: run.id, artifact: `daemon-darwin-arm64-${version}-${sha}` };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runMacDelivery(deliverMacHelper, {
    release_sha: process.env.RELEASE_SHA,
    release_version: process.env.RELEASE_VERSION,
  }, 'Mac helper').catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
