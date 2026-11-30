import { appendFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

export const MAC_BUILD_JOB = 'DESKTOP BUILD (macos-universal)';
export const MAC_DELIVERY_JOB = 'DESKTOP MAC DELIVERY';
export const MAC_DELIVERY_STEP = 'Select a completed Mac installer build';
const SIGNED_STEPS = [
  'Notarize and staple the macOS disk image',
  'Verify the signed and notarized macOS download',
];
const DONYMAC_START_GRACE_MS = 60_000;

export function verifyMacBuild(job, url, requireSigning) {
  if (job?.conclusion !== 'success') throw new Error(`Mac desktop build failed on GitHub: ${url}`);
  if (!requireSigning) return;
  for (const step of SIGNED_STEPS) {
    if (job.steps?.find((candidate) => candidate.name === step)?.conclusion !== 'success') {
      throw new Error(`Mac desktop build is not Developer ID signed and notarized (${step} did not run): ${url}`);
    }
  }
}

function beganOnRunner(job) {
  return job?.runner_name && job.steps?.some((step) => ['in_progress', 'completed'].includes(step.status));
}

export async function deliverMacDesktop({
  api, repository, ref, runId, attempt, inputs, preferredRunner, signal,
  now = Date.now, sleep = (ms) => delay(ms, undefined, { signal }), log = console.log,
}) {
  if (!/^[a-f0-9]{40}$/i.test(inputs.release_sha) || !/^[a-z0-9.-]*$/i.test(inputs.release_version)) {
    throw new Error('Mac desktop delivery requires an immutable source SHA and a valid release version');
  }
  const actions = `repos/${repository}/actions`;
  const runPath = (id) => `${actions}/runs/${id}`;
  // Dispatch returns an ID before the run and jobs are visible to every API reader.
  const read = (path) => api('GET', path, undefined, { allowNotFound: true });
  const runState = async (id) => await read(runPath(id)) ?? { id, status: 'queued' };
  const macJob = async (id) =>
    (await read(`${runPath(id)}/jobs?per_page=10`))?.jobs.find((job) => job.name === MAC_BUILD_JOB);
  const dispatch = async (worker) => {
    const result = await api('POST', `${actions}/workflows/mac-desktop.yml/dispatches`, {
      ref,
      inputs: { ...inputs, worker, request_id: `delivery-${runId}-${attempt}-${worker}` },
      return_run_details: true,
    });
    if (!Number.isSafeInteger(result?.workflow_run_id)) throw new Error('GitHub returned no Mac desktop attempt ID');
    log(`Mac desktop ${worker} attempt: ${result.html_url}`);
    return result.workflow_run_id;
  };
  const complete = async (run) => {
    while (run.status !== 'completed') {
      await sleep(15_000);
      run = await runState(run.id);
    }
    return run;
  };
  const cancel = (id) => api('POST', `${runPath(id)}/cancel`, undefined, { allowConflict: true, cleanup: true });
  let active;
  try {
    let run;
    if (preferredRunner === 'donymac') {
      active = await dispatch('donymac');
      const deadline = now() + DONYMAC_START_GRACE_MS;
      while (true) {
        run = await runState(active);
        const job = await macJob(active);
        if (beganOnRunner(job) || run.conclusion === 'success') break;
        if (run.status === 'completed' && run.conclusion !== 'cancelled') break;
        if (run.status === 'completed' || now() >= deadline) {
          log('Donymac did not start the Mac build. Switching to macos-latest.');
          if (run.status !== 'completed') {
            await cancel(active);
            run = await complete(await runState(active));
          }
          active = undefined;
          // A build can finish between the last queue check and cancellation.
          if (run.conclusion !== 'success') run = undefined;
          break;
        }
        await sleep(5_000);
      }
    }
    if (!run) {
      active = await dispatch('hosted');
      run = await runState(active);
    }
    run = await complete(run);
    active = undefined;
    const job = await macJob(run.id);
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
  } finally {
    if (active !== undefined) {
      await cancel(active).catch((error) => log(`Could not cancel Mac desktop attempt ${active}: ${error.message}`));
    }
  }
}

async function main() {
  const env = process.env;
  const abort = new AbortController();
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => abort.abort(new Error('Mac desktop delivery cancelled')));
  }
  const api = async (method, path, body, { allowConflict = false, allowNotFound = false, cleanup = false } = {}) => {
    const timeout = AbortSignal.timeout(cleanup ? 5_000 : 15_000);
    const response = await fetch(`${env.GITHUB_API_URL}/${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${env.GH_TOKEN}`,
        Accept: 'application/vnd.github+json',
        'Content-Type': 'application/json',
        'X-GitHub-Api-Version': '2022-11-28',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: cleanup ? timeout : AbortSignal.any([abort.signal, timeout]),
    });
    if ((allowConflict && response.status === 409) || (allowNotFound && response.status === 404)) return;
    if (!response.ok) throw new Error(`GitHub ${method} ${path} returned HTTP ${response.status}`);
    if (response.status === 200 || response.status === 201) return response.json();
  };
  const result = await deliverMacDesktop({
    api,
    repository: env.GITHUB_REPOSITORY,
    ref: env.GITHUB_REF_NAME,
    runId: env.GITHUB_RUN_ID,
    attempt: env.GITHUB_RUN_ATTEMPT,
    inputs: {
      release_sha: env.RELEASE_SHA,
      release_version: env.RELEASE_VERSION,
      desktop_version: env.DESKTOP_VERSION,
      variant: env.VARIANT,
      require_signing: env.REQUIRE_SIGNING === 'true',
    },
    preferredRunner: env.PREFERRED_RUNNER,
    signal: abort.signal,
  });
  for (const [key, value] of Object.entries(result)) appendFileSync(env.GITHUB_OUTPUT, `${key}=${value}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
