import { pathToFileURL } from 'node:url';
import { deliverMacBuild, runMacDelivery } from './mac-build-delivery.mjs';

export const MAC_BUILD_JOB = 'DESKTOP BUILD (macos-universal)';
export const MAC_DELIVERY_JOB = 'DESKTOP MAC DELIVERY';
export const MAC_DELIVERY_STEP = 'Select a completed Mac installer build';
const SIGNED_STEPS = [
  'Notarize and staple the macOS disk image',
  'Verify the signed and notarized macOS download',
];

export function verifyMacBuild(job, url, requireSigning) {
  if (job?.conclusion !== 'success') throw new Error(`Mac desktop build failed on GitHub: ${url}`);
  if (!requireSigning) return;
  for (const step of SIGNED_STEPS) {
    if (job.steps?.find((candidate) => candidate.name === step)?.conclusion !== 'success') {
      throw new Error(`Mac desktop build is not Developer ID signed and notarized (${step} did not run): ${url}`);
    }
  }
}

export async function deliverMacDesktop({ inputs, log = console.log, ...options }) {
  if (!/^[a-f0-9]{40}$/i.test(inputs.release_sha) || !/^[a-z0-9.-]*$/i.test(inputs.release_version)) {
    throw new Error('Mac desktop delivery requires an immutable source SHA and a valid release version');
  }
  const { run, job } = await deliverMacBuild({
    ...options, inputs, log,
    workflow: 'mac-desktop.yml',
    jobName: MAC_BUILD_JOB,
    buildName: 'Mac desktop',
    hostedRunner: 'macos-latest',
  });
  const url = job?.html_url ?? run.html_url;
  verifyMacBuild(run.conclusion === 'success' ? job : undefined, url, inputs.require_signing);
  if (inputs.variant === 'production' && !inputs.require_signing &&
      SIGNED_STEPS.some((name) => job.steps?.find((step) => step.name === name)?.conclusion !== 'success')) {
    log('::warning::macOS artifact UNSIGNED: signing secrets absent');
  }
  return {
    run_id: run.id,
    artifact: inputs.variant === 'production'
      ? `beeline-desktop-release-${inputs.release_version}-${inputs.release_sha}-macos-universal`
      : `beeline-desktop-${inputs.variant}-macos-universal`,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const env = process.env;
  runMacDelivery(deliverMacDesktop, {
    release_sha: env.RELEASE_SHA,
    release_version: env.RELEASE_VERSION,
    desktop_version: env.DESKTOP_VERSION,
    variant: env.VARIANT,
    require_signing: env.REQUIRE_SIGNING === 'true',
  }, 'Mac desktop').catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
