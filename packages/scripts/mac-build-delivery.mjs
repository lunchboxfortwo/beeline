import { appendFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

const DONYMAC_START_GRACE_MS = 60_000;

function beganOnRunner(job) {
  // The Jobs API can report a running job before it exposes any steps.
  return job?.runner_name === 'donymac-desktop' && (job.status === 'in_progress' ||
    job.steps?.some((step) =>
      step.status === 'in_progress' || (step.status === 'completed' && step.conclusion !== 'skipped')));
}

export async function deliverMacBuild({
  api, repository, ref, runId, attempt, inputs, preferredRunner, signal,
  workflow, jobName, buildName, hostedRunner,
  now = Date.now, sleep = (ms) => delay(ms, undefined, { signal }), log = console.log,
}) {
  const actions = `repos/${repository}/actions`;
  const runPath = (id) => `${actions}/runs/${id}`;
  // Dispatch returns an ID before the run and jobs are visible to every API reader.
  const read = (path) => api('GET', path, undefined, { allowNotFound: true });
  const runState = async (id) => await read(runPath(id)) ?? { id, status: 'queued' };
  const macJob = async (id) => (await read(`${runPath(id)}/jobs?per_page=10`))?.jobs.find((job) =>
    job.name === jobName && job.conclusion !== 'skipped');
  const dispatch = async (worker) => {
    signal?.throwIfAborted();
    const result = await api('POST', `${actions}/workflows/${workflow}/dispatches`, {
      ref,
      inputs: { ...inputs, worker, request_id: `delivery-${runId}-${attempt}-${worker}` },
      return_run_details: true,
    });
    if (!Number.isSafeInteger(result?.workflow_run_id)) throw new Error(`GitHub returned no ${buildName} attempt ID`);
    log(`${buildName} ${worker} attempt: ${result.html_url}`);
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
        let job = await macJob(active);
        if (beganOnRunner(job) || run.conclusion === 'success') break;
        const remaining = deadline - now();
        if (run.status === 'completed' || remaining <= 0) {
          if (run.status !== 'completed') {
            await cancel(active);
            run = await complete(await runState(active));
            if (run.conclusion === 'failure') job = await macJob(active);
          }
          active = undefined;
          // A build can finish between the last queue check and cancellation.
          if (run.conclusion !== 'success' && !beganOnRunner(job)) {
            log(`Donymac did not start the ${buildName} build. Switching to ${hostedRunner}.`);
            run = undefined;
          }
          break;
        }
        await sleep(Math.min(5_000, remaining));
      }
    }
    if (!run) {
      active = await dispatch('hosted');
      run = await runState(active);
    }
    run = await complete(run);
    active = undefined;
    return { run, job: await macJob(run.id) };
  } finally {
    if (active !== undefined) {
      await cancel(active).catch((error) => log(`Could not cancel ${buildName} attempt ${active}: ${error.message}`));
    }
  }
}

export async function runMacDelivery(deliver, inputs, buildName) {
  const env = process.env;
  const abort = new AbortController();
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => abort.abort(new Error(`${buildName} delivery cancelled`)));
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
  const result = await deliver({
    api,
    repository: env.GITHUB_REPOSITORY,
    ref: env.GITHUB_REF_NAME,
    runId: env.GITHUB_RUN_ID,
    attempt: env.GITHUB_RUN_ATTEMPT,
    inputs,
    preferredRunner: env.PREFERRED_RUNNER,
    signal: abort.signal,
  });
  for (const [key, value] of Object.entries(result)) appendFileSync(env.GITHUB_OUTPUT, `${key}=${value}\n`);
}
