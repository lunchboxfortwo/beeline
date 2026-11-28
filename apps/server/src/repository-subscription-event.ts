import {
  isRepositorySubscriptionEvent,
  type RepositorySubscriptionEvent,
  type RepositorySubscriptionFilter,
} from '@beeline/api-contract/phone';

type Payload = {
  source: 'repository';
  repository: string;
  actor?: string;
  number?: number;
  title?: string;
  url?: string;
  merged?: boolean;
  headBranch?: string;
  baseBranch?: string;
  branch?: string;
  ref?: string;
  headSha?: string;
  workflow?: string;
  workflowPath?: string;
  conclusion?: string;
  runId?: number;
  name?: string;
  tag?: string;
};

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : {};
}

function bounded(value: unknown, length = 500): string | undefined {
  return typeof value === 'string' && value ? value.slice(0, length) : undefined;
}

function positiveInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function branch(value: unknown): string | undefined {
  return typeof value === 'string' ? bounded(value.replace(/^refs\/heads\//, '')) : undefined;
}

export function repositorySubscriptionEvent(event: string, body: Record<string, unknown>):
  { events: RepositorySubscriptionEvent[]; payload: Payload } | undefined {
  const action = typeof body.action === 'string' ? body.action : '';
  const eventName = event === 'push' ? event : `${event === 'issues' ? 'issue' : event}.${action}`;
  const repository = bounded(record(body.repository).full_name);
  if (!repository || !isRepositorySubscriptionEvent(eventName)) return undefined;

  const payload: Payload = {
    source: 'repository', repository,
    actor: bounded(record(body.sender).login, 100) ??
      (event === 'push' ? bounded(record(body.pusher).name, 100) : undefined),
  };
  const events: RepositorySubscriptionEvent[] = [eventName];
  if (event === 'pull_request' || event === 'issues') {
    const item = record(event === 'pull_request' ? body.pull_request : body.issue);
    payload.number = positiveInteger(item.number ?? body.number);
    payload.title = bounded(item.title);
    payload.url = bounded(item.html_url);
    if (event === 'pull_request') {
      payload.merged = item.merged === true;
      payload.headBranch = branch(record(item.head).ref);
      payload.baseBranch = branch(record(item.base).ref);
      if (eventName === 'pull_request.closed' && payload.merged) events.push('pull_request.merged');
    }
  } else if (event === 'push') {
    payload.ref = bounded(body.ref);
    if (payload.ref?.startsWith('refs/heads/')) payload.branch = branch(body.ref);
    payload.headSha = bounded(body.after, 64);
  } else if (event === 'workflow_run') {
    const run = record(body.workflow_run);
    const workflow = record(body.workflow);
    payload.workflow = bounded(run.name) ?? bounded(workflow.name);
    payload.workflowPath = bounded(run.path) ?? bounded(workflow.path);
    payload.branch = branch(run.head_branch);
    payload.headSha = bounded(run.head_sha, 64);
    payload.conclusion = bounded(run.conclusion, 64);
    payload.url = bounded(run.html_url);
    payload.runId = positiveInteger(run.id);
  } else if (event === 'check_suite' || event === 'check_run') {
    const check = record(body[event]);
    payload.branch = branch(check.head_branch ?? record(check.check_suite).head_branch);
    payload.headSha = bounded(check.head_sha, 64);
    payload.conclusion = bounded(check.conclusion, 64);
    payload.url = bounded(check.html_url) ?? bounded(check.url);
    if (event === 'check_run') payload.name = bounded(check.name);
  } else if (event === 'release') {
    const release = record(body.release);
    payload.tag = bounded(release.tag_name);
    payload.name = bounded(release.name);
    payload.url = bounded(release.html_url);
  }
  return { events, payload };
}

export function matchesRepositorySubscription(filter: RepositorySubscriptionFilter | null, payload: Payload): boolean {
  if (!filter) return true;
  return (filter.prNumber === undefined || filter.prNumber === payload.number) &&
    (filter.branch === undefined || [payload.branch, payload.baseBranch, payload.headBranch].includes(filter.branch)) &&
    (filter.workflow === undefined || [payload.workflow, payload.workflowPath?.split('/').at(-1)]
      .some(value => value?.toLowerCase() === filter.workflow)) &&
    (filter.conclusion === undefined || filter.conclusion === payload.conclusion?.toLowerCase()) &&
    (filter.merged === undefined || filter.merged === payload.merged);
}
