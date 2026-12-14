import { execFileSync } from 'node:child_process';
import { appendFileSync, writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const bad = (job) => !['success', 'skipped', 'neutral'].includes(job.conclusion);
export function classify(attempts) {
  if (!attempts.length || attempts.some(a => a.sha !== attempts[0].sha)) throw new Error('Attempts must share one SHA');
  const first = attempts[0];
  const last = attempts.at(-1);
  const flakyJobs = [], failures = [];
  for (const job of first.jobs.filter(bad)) {
    const retry = last === first ? undefined : last.jobs.find(j => j.name === job.name);
    const entry = { name: job.name, attempts: [job, ...(retry ? [retry] : [])] };
    (retry?.conclusion === 'success' ? flakyJobs : failures).push(entry);
  }
  for (const job of last.jobs.filter(bad)) {
    if (!failures.some(j => j.name === job.name) && !flakyJobs.some(j => j.name === job.name)) failures.push({ name: job.name, attempts: [job] });
  }
  const jobs = attempts.flatMap(a => a.jobs);
  const starts = jobs.map(j => Date.parse(j.started_at)).filter(Number.isFinite);
  const ends = jobs.map(j => Date.parse(j.completed_at)).filter(Number.isFinite);
  return { schemaVersion: 1, sha: first.sha, attempts, flakyJobs, failures,
    wallClockMinutes: starts.length && ends.length ? (Math.max(...ends) - Math.min(...starts)) / 60000 : 0,
    runnerMinutes: jobs.reduce((n, j) => n + Math.max(0, (Date.parse(j.completed_at) - Date.parse(j.started_at)) / 60000 || 0), 0) };
}

const POLL_MS = 30_000;
const WATCH_TIMEOUT_MS = 90 * 60_000;
const CHECKS_WORKFLOW = 'actions/workflows/checks.yml';

class WatchTimeout extends Error {}

async function findChecksRun(api, title, createdAfter) {
  const query = new URLSearchParams({
    branch: 'main', event: 'workflow_dispatch', created: `>=${createdAfter}`, per_page: '100',
  });
  const matches = new Map();
  for (let page = 1; ; page++) {
    const { total_count, workflow_runs } = await api('GET', `${CHECKS_WORKFLOW}/runs?${query}&page=${page}`);
    if (total_count > 1000) throw new Error('Checks run lookup exceeded GitHub’s search limit');
    for (const run of workflow_runs) {
      if (run.event === 'workflow_dispatch' && run.head_branch === 'main' && run.display_title === title)
        matches.set(run.id, run);
    }
    if (matches.size > 1) throw new Error(`${title} matched ${matches.size} Checks runs: ${[...matches.keys()].join(', ')}`);
    if (page * 100 >= total_count) return matches.values().next().value;
  }
}

async function readAttempt(api, run, completed, sha) {
  const attempt = completed.run_attempt;
  const { jobs, total_count } = await api('GET', `actions/runs/${run.id}/attempts/${attempt}/jobs?per_page=100`);
  if (total_count > jobs.length) throw new Error('Job list truncated');
  for (const job of jobs.filter(bad)) {
    try {
      const log = await api('LOG', `actions/jobs/${job.id}/logs`);
      job.failingTests = [...new Set(log.split('\n').filter(l => /(?:not ok \d+|FAIL\s|✕|×)/.test(l)).map(l => l.replace(/\u001b\[[0-9;]*m/g, '').slice(0, 1000)))].slice(0, 100);
    } catch (error) {
      if (error instanceof WatchTimeout) throw error;
      job.logError = error.message;
    }
  }
  return { attempt, sha, url: `${run.html_url}/attempts/${attempt}`, conclusion: completed.conclusion, jobs };
}

async function shouldRetry(api, { conclusion, jobs }) {
  if (conclusion === 'failure' || conclusion === 'timed_out') return true;
  if (conclusion !== 'cancelled') return false;
  for (const job of jobs.filter(job => job.conclusion === 'cancelled')) {
    // GitHub can report a job timeout as a cancellation with a failure annotation.
    for (let page = 1; ; page++) {
      const annotations = await api('GET', `check-runs/${job.id}/annotations?per_page=100&page=${page}`);
      if (annotations.some(a => a.annotation_level === 'failure'
        && /^The job has exceeded the maximum execution time of \d+(?:h\d+)?m\d+s$/.test(a.message))) return true;
      if (annotations.length < 100) break;
    }
  }
  return false;
}

async function runNightly({ api, requestId, releaseRunId = '', releaseSha = '', timeoutMs }) {
  if (!/^\d+(?:-\d+)?$/.test(requestId)) throw new Error('Invalid nightly request identity');
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error('Invalid nightly watch timeout');
  const pinned = releaseSha.trim();
  if (pinned === 'main' || /[\s/]/.test(pinned)) throw new Error('Release SHA is not a commit');
  const releases = await api('GET', 'actions/workflows/unified-release.yml/runs?branch=main&per_page=100');
  // A release can dispatch nightly before its last job completes.
  const caller = releaseRunId.trim();
  const active = releases.workflow_runs.filter(run => run.status !== 'completed' && !(caller && String(run.id) === caller));
  if (active.length) {
    return { schemaVersion: 1, skipped: true, reason: 'A unified-release run on main is active', releases: active.map(run => run.html_url) };
  }

  const sha = pinned || (await api('GET', 'commits/main')).sha;
  const title = `Nightly Checks ${requestId} ${sha}`;
  const createdAfter = new Date(Date.now() - 60_000).toISOString();
  const deadline = performance.now() + timeoutMs;
  const watchApi = async (method, endpoint, body) => {
    const remaining = deadline - performance.now();
    if (remaining <= 0) throw new WatchTimeout();
    try {
      return await api(method, endpoint, body, Math.ceil(remaining));
    } finally {
      if (performance.now() >= deadline) throw new WatchTimeout();
    }
  };
  const waitFor = async read => {
    for (;;) {
      const found = await read();
      if (found) return found;
      await sleep(Math.min(POLL_MS, deadline - performance.now()));
    }
  };

  let run;
  const attempts = [];
  try {
    // The dispatch ref is a branch. The title carries the pinned checkout SHA
    // even if main advances between resolving the commit and starting Checks.
    await watchApi('POST', `${CHECKS_WORKFLOW}/dispatches`, {
      ref: 'main', inputs: { suite: 'all', nightly_id: requestId, pinned_sha: sha },
    });
    run = await waitFor(() => findChecksRun(watchApi, title, createdAfter));
    for (let attempt = 1; attempt <= 2; attempt++) {
      const completed = await waitFor(async () => {
        const state = await watchApi('GET', `actions/runs/${run.id}`);
        if (state.head_sha !== run.head_sha || state.run_attempt > attempt)
          throw new Error(`Checks run ${run.id} changed while waiting for attempt ${attempt}`);
        if (state.run_attempt === attempt && state.status === 'completed') return state;
      });
      attempts.push(await readAttempt(watchApi, run, completed, sha));
      if (attempt === 2 || !(await shouldRetry(watchApi, attempts[0]))) break;
      await watchApi('POST', `actions/runs/${run.id}/rerun-failed-jobs`);
    }
  } catch (error) {
    if (!(error instanceof WatchTimeout)) throw error;
    const infrastructureError = run
      ? `Deadline expired while watching Checks run ${run.id}`
      : `Deadline expired without finding a Checks run titled ${title}`;
    return { schemaVersion: 1, verdict: 'timeout', requestId, sha, runUrl: run?.html_url, attempts, infrastructureError };
  }
  const result = classify(attempts);
  if (attempts.at(-1).conclusion !== 'success' && result.failures.length === 0)
    result.failures.push({ name: 'Checks workflow', attempts: attempts.map(a => ({ url: a.url, conclusion: a.conclusion })) });
  return { ...result, verdict: result.failures.length ? 'failure' : 'pass', requestId, runUrl: run.html_url };
}

// The fix loop reads open `nightly-checks` issues the same way it reads
// release failures, so a night's result needs no agent turn to fetch it.
// One issue per job: a real failure (failed twice), a flaky job (passed on the
// rerun; each flaky night adds a comment), or a night that did not finish. An
// issue closes when its job next passes on the first attempt.
export const NIGHTLY_LABEL = 'nightly-checks';
const failedTitle = (name, scope = 'Nightly Checks') => `${scope}: ${name} ${scope === 'Nightly Checks' ? 'failed twice' : 'failed'}`;
const flakyTitle = (name, scope = 'Nightly Checks') => `${scope}: ${name} is flaky`;
const UNFINISHED = 'Nightly Checks: the nightly run did not finish';
export async function publishIssues({ api, result, runUrl, scope = 'Nightly Checks' }) {
  if (!result || result.skipped) return [];
  const open = (await api('GET', `issues?labels=${NIGHTLY_LABEL}&state=open&per_page=100`)).filter(issue => !issue.pull_request);
  const actions = [];
  const note = async (title, body) => {
    const issue = open.find(item => item.title === title);
    if (issue) await api('POST', `issues/${issue.number}/comments`, { body });
    else await api('POST', 'issues', { title, body, labels: [NIGHTLY_LABEL] });
    actions.push([issue ? 'comment' : 'open', title]);
  };
  const close = async (issue, body) => {
    await api('POST', `issues/${issue.number}/comments`, { body });
    await api('PATCH', `issues/${issue.number}`, { state: 'closed', state_reason: 'completed' });
    actions.push(['close', issue.title]);
  };
  if (result.infrastructureError) {
    await note(UNFINISHED, `Run ${runUrl} did not finish: ${String(result.infrastructureError).slice(0, 500)}`);
    return actions;
  }
  const links = job => job.attempts.map(a => `[${a.conclusion}](${a.html_url || a.url})`).join(' → ');
  for (const job of result.failures) {
    const tests = job.attempts.flatMap(a => a.failingTests ?? []).slice(0, 20).map(t => `- \`${t.slice(0, 200)}\``).join('\n');
    await note(failedTitle(job.name, scope), `Commit ${result.sha}, run ${runUrl}: ${links(job)}\n\n${tests || 'No failing test names were found in the job log.'}`);
  }
  for (const job of result.flakyJobs) await note(flakyTitle(job.name, scope), `Flaky on commit ${result.sha}, run ${runUrl}: ${links(job)}`);
  const first = result.attempts[0]?.jobs ?? [];
  for (const issue of open) {
    if (scope === 'Nightly Checks' && issue.title === UNFINISHED) { await close(issue, `Run ${runUrl} finished.`); continue; }
    const name = [...first.map(j => j.name)].find(n => issue.title === failedTitle(n, scope) || issue.title === flakyTitle(n, scope));
    if (name && first.find(j => j.name === name).conclusion === 'success') await close(issue, `${name} passed on the first attempt on commit ${result.sha}, run ${runUrl}.`);
  }
  return actions;
}

function summarize(result) {
  if (result.skipped) return `${result.reason}\n`;
  const verdict = `## Nightly Checks\nVerdict: ${result.verdict}\n`;
  const commit = result.sha ? `Commit: ${result.sha}\n` : '';
  const run = result.runUrl ? `[Checks run](${result.runUrl})\n` : '';
  if (result.infrastructureError) return `${verdict}${commit}${run}\n${result.infrastructureError}\n`;
  const attempts = result.attempts.map(a => `[Attempt ${a.attempt}](${a.url})`).join(' · ');
  const jobs = [...result.failures, ...result.flakyJobs].map(j =>
    `- ${j.name}: ${j.attempts.map(a => `[${a.conclusion}](${a.html_url || a.url})`).join(' → ')}`).join('\n');
  return `${verdict}${commit}\nFailures: ${result.failures.length}; flaky jobs: ${result.flakyJobs.length}\n\n`
    + `Wall clock: ${result.wallClockMinutes.toFixed(2)} minutes; runner time: ${result.runnerMinutes.toFixed(2)} minutes\n\n`
    + `${attempts}\n\n${jobs}\n`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const repo = process.env.GITHUB_REPOSITORY;
  const api = async (method, endpoint, body, remainingMs = Infinity) => {
    const args = ['api', ...(method === 'LOG' ? [] : ['--method', method]), `repos/${repo}/${endpoint}`];
    if (body) args.push('--input', '-');
    const output = execFileSync('gh', args, {
      input: body ? JSON.stringify(body) : undefined, encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024, timeout: Math.min(30_000, remainingMs),
    });
    return method === 'LOG' ? output : output.trim() ? JSON.parse(output) : null;
  };
  const { GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT, GITHUB_SERVER_URL, GITHUB_STEP_SUMMARY } = process.env;
  const requestId = Number(GITHUB_RUN_ATTEMPT) > 1 ? `${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}` : GITHUB_RUN_ID;
  const runLink = `${GITHUB_SERVER_URL}/${repo}/actions/runs/${GITHUB_RUN_ID}`;

  let result;
  try {
    result = await runNightly({
      api, requestId, releaseRunId: process.env.RELEASE_RUN_ID, releaseSha: process.env.RELEASE_SHA,
      timeoutMs: Number(process.env.NIGHTLY_CHECKS_TIMEOUT_MS ?? WATCH_TIMEOUT_MS),
    });
  } catch (error) {
    result = { schemaVersion: 1, verdict: 'error', requestId, infrastructureError: error.message };
  }
  writeFileSync('nightly-checks.json', JSON.stringify(result, null, 2) + '\n');
  if (GITHUB_STEP_SUMMARY) appendFileSync(GITHUB_STEP_SUMMARY, summarize(result));
  if (result.infrastructureError) console.error(result.infrastructureError);
  await publishIssues({ api, result, runUrl: result.runUrl ?? runLink });
  if (!result.skipped && result.verdict !== 'pass') process.exitCode = 1;
}
