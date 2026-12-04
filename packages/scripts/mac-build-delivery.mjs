import { appendFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

const DONYMAC_START_GRACE_MS = 60_000;
const DISPATCH_LOOKUP_TIMEOUT_MS = 3_000;
const DISPATCH_LOOKUP_POLL_MS = 500;

function beganOnRunner(job) {
  // The Jobs API can report a running job before it exposes any steps.
  return job?.runner_name === 'donymac-desktop' && (job.status === 'in_progress' ||
    job.steps?.some((step) =>
      step.status === 'in_progress' || (step.status === 'completed' && step.conclusion !== 'skipped')));
}

function startedOrSucceeded(run, job) {
  return beganOnRunner(job) || run.conclusion === 'success' || job?.conclusion === 'success';
}

async function findDispatchedRun(api, workflowPath, requestId) {
  const cleanupSignal = AbortSignal.timeout(DISPATCH_LOOKUP_TIMEOUT_MS);
  while (true) {
    const { workflow_runs } = await api('GET', `${workflowPath}/runs?event=workflow_dispatch&per_page=30`, undefined, { cleanupSignal });
    const run = workflow_runs.find((candidate) =>
      Number.isSafeInteger(candidate.id) && candidate.display_title?.endsWith(`· ${requestId}`));
    if (run) return run.id;
    await delay(DISPATCH_LOOKUP_POLL_MS, undefined, { signal: cleanupSignal });
  }
}

export async function deliverMacBuild({
  api, repository, ref, runId, attempt, inputs, preferredRunner, signal,
  workflow, jobName, buildName, hostedRunner,
  now = Date.now, sleep = (ms) => delay(ms, undefined, { signal }), log = console.log,
}) {
  const actions = `repos/${repository}/actions`;
  const workflowPath = `${actions}/workflows/${workflow}`;
  const runPath = (id) => `${actions}/runs/${id}`;
  // Dispatch returns an ID before the run and jobs are visible to every API reader.
  const read = (path) => api('GET', path, undefined, { allowNotFound: true });
  const runState = async (id) => await read(runPath(id)) ?? { id, status: 'queued' };
  const macJob = async (id) => (await read(`${runPath(id)}/jobs?per_page=10`))?.jobs.find((job) =>
    job.name === jobName && job.conclusion !== 'skipped');
  let active;
  const dispatch = async (worker) => {
    signal?.throwIfAborted();
    const requestId = `delivery-${runId}-${attempt}-${worker}`;
    let result;
    try {
      result = await api('POST', `${workflowPath}/dispatches`, {
        ref,
        inputs: { ...inputs, worker, request_id: requestId },
        return_run_details: true,
      }, { finishOnAbort: true });
      if (!Number.isSafeInteger(result?.workflow_run_id)) throw new Error(`GitHub returned no ${buildName} attempt ID`);
      active = result.workflow_run_id;
    } catch (error) {
      if (!signal?.aborted) throw error;
      // GitHub may have accepted the request even if no response reached us.
      try {
        active = await findDispatchedRun(api, workflowPath, requestId);
      } catch (lookupError) {
        log(`Could not find ${buildName} attempt ${requestId} to cancel: ${lookupError.message}`);
      }
    }
    signal?.throwIfAborted();
    log(`${buildName} ${worker} attempt: ${result.html_url}`);
  };
  const complete = async (run) => {
    while (run.status !== 'completed') {
      await sleep(15_000);
      run = await runState(run.id);
    }
    return run;
  };
  const cancel = (id) => api('POST', `${runPath(id)}/cancel`, undefined, { allowConflict: true, cleanup: true });
  try {
    let run;
    if (preferredRunner === 'donymac') {
      await dispatch('donymac');
      const deadline = now() + DONYMAC_START_GRACE_MS;
      while (true) {
        run = await runState(active);
        const job = await macJob(active);
        if (startedOrSucceeded(run, job)) break;
        const remaining = deadline - now();
        if (run.status === 'completed' || remaining <= 0) {
          if (run.status !== 'completed') {
            await cancel(active);
            // Preserve a build that started as we canceled. GitHub may take
            // longer to stop a queued run, so only check its state once.
            const [latestRun, latestJob] = await Promise.all([runState(active), macJob(active)]);
            if (startedOrSucceeded(latestRun, latestJob)) {
              run = latestRun;
              break;
            }
          }
          active = undefined;
          log(`Donymac did not start the ${buildName} build. Switching to ${hostedRunner}.`);
          run = undefined;
          break;
        }
        await sleep(Math.min(5_000, remaining));
      }
    }
    if (!run) {
      await dispatch('hosted');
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
  const dispatchAbort = new AbortController();
  abort.signal.addEventListener('abort', () => {
    // Leave time to recover the attempt and cancel it before Actions kills the step.
    setTimeout(() => dispatchAbort.abort(abort.signal.reason), 2_000).unref();
  }, { once: true });
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => abort.abort(new Error(`${buildName} delivery cancelled`)));
  }
  const api = async (method, path, body, {
    allowConflict = false, allowNotFound = false, cleanup = false, cleanupSignal, finishOnAbort = false,
  } = {}) => {
    const timeout = cleanupSignal ?? AbortSignal.timeout(cleanup ? 5_000 : 15_000);
    const parentSignal = finishOnAbort ? dispatchAbort.signal : abort.signal;
    const signal = cleanup || cleanupSignal ? timeout : AbortSignal.any([parentSignal, timeout]);
    const response = await fetch(`${env.GITHUB_API_URL}/${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${env.GH_TOKEN}`,
        Accept: 'application/vnd.github+json',
        'Content-Type': 'application/json',
        'X-GitHub-Api-Version': '2022-11-28',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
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
