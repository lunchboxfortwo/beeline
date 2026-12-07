import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { DaemonApiClient } from './daemon-api-client.js';
import { GrantRunnerServer, type GrantCommandRunner } from './grant-runner.js';
import { callAgentTool } from './read-only-mcp-open-poll.js';
import { withToolResult } from './read-only-mcp.js';
import { brokerRequest } from './registry-mcp.js';
import { SessionResources } from './session-resources.js';
import { boundToolResult, TOOL_OUTPUT_CAP_BYTES } from './tool-output-budget.js';
import type { PreparedCheckout, WorkspaceCheckout } from './workspace-checkout.js';

vi.mock('./registry-mcp.js', () => ({ brokerRequest: vi.fn(async (_socket, request) => {
  const rpc = JSON.parse(request.line);
  return rpc.id === undefined ? [] : [JSON.stringify({ id: rpc.id, result: rpc.method === 'tools/list' ? { tools: [{ name: 'lookup' }] } : {} })];
}) }));
const roots: string[] = [];
afterEach(async () => { vi.unstubAllEnvs(); vi.clearAllMocks(); for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });

async function fixture(reviewer?: { checkout: WorkspaceCheckout; headSha: string; failure?: PreparedCheckout['failure'] }) {
  const root = await mkdtemp(join(tmpdir(), 'session-resources-')); roots.push(root);
  const cachePath = join(root, 'context.json');
  const execute = vi.fn(() => new Promise(() => {}));
  const configured = vi.fn(async () => {});
  const resources = new SessionResources({
    api: { execute } as unknown as DaemonApiClient,
    placeId: reviewer ? 'corner' : 'room', parentRoomId: reviewer ? 'room' : undefined,
    agentId: 'agent', workspaceId: 'workspace', cachePath, brokerSocket: '/fixture',
    configured, checkout: reviewer && (async () => ({ checkout: reviewer.checkout, failure: reviewer.failure })),
    checkoutStatus: reviewer && (async () => ({
      path: reviewer.checkout.path, branch: reviewer.checkout.branch, headSha: reviewer.checkout.headSha,
    })),
    threadRole: reviewer && (() => ({ role: 'reviewer', review: { pullRequestNumber: 42, headSha: reviewer.headSha } })),
  });
  return { resources, execute, configured, cachePath, root };
}

async function sessionToolBridge(resources: SessionResources, workspaceText = '') {
  const server = new GrantRunnerServer({} as GrantCommandRunner, async () => workspaceText,
    async (_place, input) => resources.readForTool(input.name, input.cursor, input.prepare === true));
  const endpoint = await server.start();
  vi.stubEnv('BEELINE_GRANT_RUNNER_FILE', '');
  vi.stubEnv('BEELINE_GRANT_RUNNER_URL', endpoint.url);
  vi.stubEnv('BEELINE_GRANT_RUNNER_TOKEN', endpoint.token);
  vi.stubEnv('BEELINE_DAEMON_ROOM_ID', 'room');
  vi.stubEnv('BEELINE_DAEMON_CORNER_ID', 'corner');
  vi.stubEnv('BEELINE_CORNER_REPOSITORY', '1');
  return server;
}

it.each([
  ['long ASCII', join('/work', ...Array(17).fill('nested-checkout-'.padEnd(194, 'x')), 'example'), 'main', 24_576, 'feature/stack-base'],
  ['long JSON-escaped', join('/work', ...Array(19).fill('\u0001'.repeat(213)), 'example'), ['release', ...Array(10).fill('x'.repeat(250))].join('/'), TOOL_OUTPUT_CAP_BYTES, undefined],
] as const)('keeps full checkout fields in both preparation tools with a %s path', async (label, path, targetBranch, detailsBudget, prBase) => {
  const checkout = { path, branch: 'feature/corner-example', headSha: 'a'.repeat(40), targetBranch };
  const workspaceText = `Checkout ready at ${path} on branch ${checkout.branch} (target ${targetBranch}). HEAD is ${checkout.headSha}.`;
  const reviewHead = 'd'.repeat(40);
  const f = await fixture({ checkout, headSha: reviewHead });
  const description = 'Show session commands and options. '.repeat(1_000);
  f.resources.context.configuration = {
    commands: [{ name: 'help', description }], yoloMode: false, isReviewer: false,
  };
  f.resources.context.grants = {
    grants: Array.from({ length: 300 }, (_, index) => ({
      grantId: `grant-${index}`, workspaceId: 'workspace', roomId: index % 2 ? 'corner' : 'room', kind: 'path',
      target: `/work/shared/${index}`, status: 'approved', requestedBy: 'owner',
    })).concat(Array.from({ length: 60 }, (_, index) => ({
      grantId: `elsewhere-${index}`, workspaceId: 'workspace', roomId: `other-room-${index % 7}`, kind: 'command',
      target: `/work/scripts/elsewhere-${index}.sh`, status: 'approved', requestedBy: 'owner',
      script: { path: `/work/scripts/elsewhere-${index}.sh`, sha256: 'b'.repeat(64), bytes: 1_400, contents: 'echo elsewhere\n'.repeat(100) },
    }))),
  };
  f.resources.context.roster = { members: Array.from({ length: 40 }, (_, index) => ({
    identityId: `member-${index}`, kind: 'human' as const, name: `Member ${index}`, role: 'member' as const,
    soul: { name: `Member ${index}`, instructions: 'Long persona text. '.repeat(60), avatarSeed: 'seed', authoredBy: 'owner', updatedAt: 1 },
  })) } as never;
  f.resources.context.restore = {
    cornerId: 'corner', objective: 'Fix it', closeRequested: false, implementerAgentId: 'implementer', featureBranch: 'feature/corner-example',
    lifecycle: { lifecycle: 'in-review', checks: 'passing', pr: { number: 42, url: 'https://github.com/o/r/pull/42', title: 'Fix', targetBranch: prBase ?? targetBranch, headSha: 'c'.repeat(40) } },
  } as never;
  f.resources.context.repository = { resolution: 'repository', targetBranch };
  f.resources.status.threads = 'Thread read failed. ' + '\u0001'.repeat(2_000);
  f.resources.status.roster = 'Roster read failed.' + (label === 'long JSON-escaped' ? '\u0001'.repeat(2_000) : '');
  for (const key of ['modelCatalog', 'configuration', 'repository', 'restore', 'grants'] as const) {
    f.resources.status[key] = 'Optional read failed. ' + '\u0001'.repeat(2_000);
  }
  const server = await sessionToolBridge(f.resources, workspaceText);
  try {
    const cold = await withToolResult(() => callAgentTool('read', { facet: 'session', name: 'details' }, 'cold'));
    expect(Buffer.byteLength(JSON.stringify(cold))).toBeLessThanOrEqual(detailsBudget);
    expect(await boundToolResult(cold, f.root)).toBe(cold);
    expect(JSON.parse(cold.content[0]!.text)).toMatchObject({
      checkout, thread: { role: 'reviewer', pullRequest: { number: 42, headSha: reviewHead } },
    });
    const prepared = await withToolResult(() => callAgentTool('read', { facet: 'session', name: 'prepare' }, 'prepare'));
    const workspace = await withToolResult(() => callAgentTool('workspace', {}, 'workspace'));
    for (const result of [prepared, workspace]) {
      expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(TOOL_OUTPUT_CAP_BYTES);
      expect(await boundToolResult(result, f.root)).toBe(result);
    }
    const output = prepared.content[0]!.text;
    expect(workspace.content[0]!.text === workspaceText).toBe(true);
    expect(JSON.parse(output)).toMatchObject({
      checkout, thread: { role: 'reviewer', pullRequest: { number: 42, headSha: reviewHead } },
      status: { setup: 'ready' },
      counts: { grants: 300, resources: 5 },
      details: 'read(facet:session,name:details)',
    });
    const status = await withToolResult(() => callAgentTool('read', { facet: 'session' }, 'status'));
    expect(status).toEqual(prepared);
    expect(output).not.toContain('/work/shared/');
    expect(output).not.toContain(description);
    const text = cold.content[0]!.text;
    expect(text).not.toContain('elsewhere');
    const body = JSON.parse(text);
    expect(body).toMatchObject({
      checkout, thread: { role: 'reviewer', pullRequest: { number: 42, headSha: reviewHead } },
      otherGrants: { count: 60, read: 'request_grant(mode:list)' },
    });
    for (const response of [text, output]) {
      const parsed = JSON.parse(response);
      expect(Object.keys(parsed).slice(0, 2)).toEqual(['checkout', 'thread']);
      expect(parsed.thread.pullRequest.targetBranch).toBe(prBase);
      for (const field of [checkout.branch, checkout.headSha, targetBranch, reviewHead, ...(prBase ? [prBase] : [])])
        expect(response.split(field)).toHaveLength(2);
    }
    const seen = body.grants?.grants.map((grant: { grantId: string }) => grant.grantId) ?? [];
    let link = (body.more['grants.grants'] ?? body.more.grants).read;
    while (link && seen.length < 300) {
      const details = await withToolResult(() => callAgentTool('read', link, 'grants'));
      expect(Buffer.byteLength(JSON.stringify(details))).toBeLessThanOrEqual(24_576);
      expect(await boundToolResult(details, f.root)).toBe(details);
      const page = JSON.parse(details.content[0]!.text);
      expect(page.count).toBe(300);
      expect(page.items.length).toBeGreaterThan(0);
      seen.push(...page.items.map((grant: { grantId: string }) => grant.grantId));
      link = page.next;
    }
    expect(seen).toEqual(Array.from({ length: 300 }, (_, index) => `grant-${index}`));

    f.resources.context.modelCatalog = [{
      id: 'model', category: 'model',
      options: Array.from({ length: 40 }, (_, index) => ({ id: `model-${index}`, description: 'A model description. '.repeat(100) })),
    }];
    const largeCatalog = await withToolResult(() => callAgentTool('read', { facet: 'session', name: 'details' }, 'large-catalog'));
    expect(Buffer.byteLength(JSON.stringify(largeCatalog))).toBeLessThanOrEqual(detailsBudget);
    expect(await boundToolResult(largeCatalog, f.root)).toBe(largeCatalog);
    const catalog = JSON.parse(largeCatalog.content[0]!.text);
    expect(catalog.checkout).toMatchObject(checkout);
    expect(catalog.more.modelCatalog.count ?? catalog.more.modelCatalog.counts.modelCatalog).toBe(1);
    const entry = await withToolResult(() => callAgentTool('read', { facet: 'session', name: 'details:modelCatalog.0.options' }, 'catalog-page'));
    expect(Buffer.byteLength(JSON.stringify(entry))).toBeLessThanOrEqual(24_576);
    expect(await boundToolResult(entry, f.root)).toBe(entry);
    expect(JSON.parse(entry.content[0]!.text)).toMatchObject({
      count: 40, items: expect.arrayContaining([expect.objectContaining({ id: 'model-0' })]),
    });
    if (label === 'long JSON-escaped') {
      checkout.targetBranch = ['release', ...Array(16).fill('x'.repeat(250))].join('/');
      for (const name of ['prepare', 'details']) {
        const response = await withToolResult(() => callAgentTool('read', { facet: 'session', name }, name));
        expect(Buffer.byteLength(JSON.stringify(response))).toBeLessThanOrEqual(TOOL_OUTPUT_CAP_BYTES);
        const page = JSON.parse(response.content[0]!.text);
        expect(page.checkout).toMatchObject({ path, headSha: checkout.headSha });
        const target = await withToolResult(() => callAgentTool('read', page.more['checkout.targetBranch'].read, 'target'));
        expect(JSON.parse(target.content[0]!.text)).toEqual({ value: checkout.targetBranch });
      }
    }
  } finally {
    await server.close();
  }
});

it('returns checkout facts with a bounded build failure through session prepare', async () => {
  const checkout = {
    path: join('/work', ...Array(19).fill('\u0001'.repeat(213)), 'example'),
    branch: 'feature/corner-example',
    headSha: 'a'.repeat(40),
    targetBranch: ['release', ...Array(12).fill('x'.repeat(250))].join('/'),
  };
  const diagnostic = 'npm run build failed: missing dependency\n' + '\u0001'.repeat(10_000);
  const f = await fixture({
    checkout: { ...checkout, diagnostic }, headSha: checkout.headSha, failure: { cause: new Error(diagnostic) },
  });
  const server = await sessionToolBridge(f.resources);
  try {
    const result = await withToolResult(() => callAgentTool('read', { facet: 'session', name: 'prepare' }, 'failed'));
    expect(result.isError).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(TOOL_OUTPUT_CAP_BYTES);
    expect(await boundToolResult(result, f.root)).toBe(result);
    const body = JSON.parse(result.content[0]!.text);
    expect(body).toMatchObject({
      checkout, thread: { role: 'reviewer', pullRequest: { number: 42 } },
      status: { setup: expect.stringContaining('npm run build failed: missing dependency') },
    });
    expect(body.status.setup).toContain('[truncated]');
  } finally {
    await server.close();
  }
});

it('loads independent capabilities while another optional read hangs and never persists grants', async () => {
  const f = await fixture();
  f.execute.mockImplementation(name => name === 'listAgentGrants'
    ? Promise.resolve({ grants: [{ kind: 'path', target: '/approved', status: 'approved' }] })
    : new Promise(() => {}));
  f.resources.refresh();
  await vi.waitFor(() => expect(f.resources.read()).toMatchObject({ status: { configuration: 'loading', grants: 'ready' } }));
  await vi.waitFor(async () => expect(JSON.parse(await readFile(f.cachePath, 'utf8'))).not.toHaveProperty('grants'));
  expect(f.configured).not.toHaveBeenCalled();
});

it('returns a tool error until a Registry route loads, then attaches it to the same session tools', async () => {
  const f = await fixture(), turn = { roomId: 'room', requestId: 'item' };
  await expect(f.resources.mcp({ app: 'registry-mcp:search' }, turn)).rejects.toThrow('not available yet');
  f.execute.mockImplementation(name => name === 'getAgentConfiguration' ? Promise.resolve({ commands: [], yoloMode: false, isReviewer: false,
    registryMcpRoutes: [{ connectorId: 'connector', serverName: 'search', target: 'registry-mcp:search', routeName: 'search' }] }) : new Promise(() => {}));
  f.resources.refresh();
  await vi.waitFor(() => expect(f.resources.read()).toMatchObject({ status: { configuration: 'ready' } }));
  await expect(f.resources.mcp({ app: 'registry-mcp:search' }, turn)).resolves.toEqual({ tools: [{ name: 'lookup' }] });
  await f.resources.mcp({ app: 'registry-mcp:search', tool: 'lookup', args: { query: 'answer' } }, turn);
  expect(brokerRequest).toHaveBeenLastCalledWith('/fixture', expect.objectContaining({ turn,
    line: expect.stringContaining('"method":"tools/call"') }));
  expect(vi.mocked(brokerRequest).mock.calls.filter(([, input]) => JSON.parse(input.line).method === 'initialize')).toHaveLength(1);
});

it('filters Registry and Squire tool discovery by query, leaving an unqueried list whole', async () => {
  const catalog = [
    { name: 'use_credential', description: 'Call an API with a vaulted key', inputSchema: { type: 'object' } },
    { name: 'operate_drive', description: 'Drive a browser', inputSchema: { type: 'object' } },
    { name: 'list_credentials', description: 'List vaulted keys', inputSchema: { type: 'object' } },
  ];
  const f = await fixture(), turn = { roomId: 'room', requestId: 'item' };
  vi.mocked(brokerRequest).mockImplementation(async (_socket, request) => {
    const rpc = JSON.parse(request.line);
    return rpc.id === undefined ? [] : [JSON.stringify({ id: rpc.id, result: rpc.method === 'tools/list' ? { tools: catalog } : {} })];
  });
  f.execute.mockImplementation(name => name === 'getAgentConfiguration' ? Promise.resolve({ commands: [], yoloMode: false, isReviewer: false,
    registryMcpRoutes: [{ connectorId: 'connector', serverName: 'search', target: 'registry-mcp:search', routeName: 'search' }] }) : new Promise(() => {}));
  f.resources.refresh();
  await vi.waitFor(() => expect(f.resources.read()).toMatchObject({ status: { configuration: 'ready' } }));
  expect(await f.resources.mcp({ app: 'registry-mcp:search' }, turn)).toEqual({ tools: catalog });
  expect(await f.resources.mcp({ app: 'registry-mcp:search', query: 'operate_drive' }, turn)).toEqual({ tools: [catalog[1]] });
  expect(await f.resources.mcp({ app: 'registry-mcp:search', query: 'VAULTED key' }, turn)).toEqual({ tools: [catalog[0], catalog[2]] });
  expect(await f.resources.mcp({ app: 'registry-mcp:search', query: 'nothing here' }, turn)).toEqual({ tools: [] });

  const squireMcp = vi.fn(async () => ({ tools: catalog }));
  const squire = new SessionResources({ api: { execute: f.execute } as unknown as DaemonApiClient, placeId: 'room', agentId: 'agent',
    workspaceId: 'workspace', cachePath: f.cachePath, squireMcp });
  expect(await squire.mcp({ app: 'registry-mcp:squire', query: 'use_credential' }, turn)).toEqual({ tools: [catalog[0]] });
  expect(await squire.mcp({ app: 'registry-mcp:squire' }, turn)).toEqual({ tools: catalog });
  squireMcp.mockResolvedValueOnce({ content: [] } as never);
  expect(await squire.mcp({ app: 'registry-mcp:squire', tool: 'use_credential', args: {}, query: 'x' }, turn)).toEqual({ content: [] });
});

it('a configuration notification reads only configuration, preserving unrelated optional context', async () => {
  const f=await fixture();
  f.resources.context.roster={members:[]};
  f.resources.context.repository={resolution:'none'};
  f.resources.refreshConfiguration();
  await vi.waitFor(()=>expect(f.execute).toHaveBeenCalledOnce());
  expect(f.execute).toHaveBeenCalledWith('getAgentConfiguration',{agentId:'agent',roomId:'room'});
  expect(f.resources.context).toMatchObject({roster:{members:[]},repository:{resolution:'none'}});
});


it.each(['success', 'failure'] as const)('ignores a superseded thread read ending in %s', async outcome => {
  const f = await fixture();
  let resolveOlder!: (value: unknown) => void;
  let rejectOlder!: (error: Error) => void;
  const older = new Promise((resolve, reject) => { resolveOlder = resolve; rejectOlder = reject; });
  const latest = { corners: [{ cornerId: 'new-thread', parentRoomId: 'room', name: 'Game fix',
    createdBy: 'agent', archived: false, objective: 'Repair the start button' }] };
  f.execute.mockImplementationOnce(() => older).mockResolvedValueOnce(latest);
  const duringTurn = f.resources.refreshThreads();
  const afterTurn = f.resources.refreshThreads();
  await afterTurn;
  expect(f.resources.read(true)).toMatchObject({ threads: latest, status: { threads: 'ready' } });
  if (outcome === 'success') resolveOlder({ corners: [] });
  else rejectOlder(new Error('old request failed'));
  await duringTurn;
  expect(f.resources.read(true)).toMatchObject({ threads: latest, status: { threads: 'ready' } });
  await vi.waitFor(async () => expect(JSON.parse(await readFile(f.cachePath, 'utf8')).threads).toEqual(latest));
});

it('keeps a superseded thread result out while the newest read is pending or fails', async () => {
  const f = await fixture();
  let resolveOlder!: (value: unknown) => void;
  let rejectLatest!: (error: Error) => void;
  const older = new Promise(resolve => { resolveOlder = resolve; });
  const latest = new Promise((_resolve, reject) => { rejectLatest = reject; });
  f.execute.mockImplementationOnce(() => older).mockImplementationOnce(() => latest);
  const duringTurn = f.resources.refreshThreads();
  const afterTurn = f.resources.refreshThreads();
  resolveOlder({ corners: [] });
  await duringTurn;
  expect(f.resources.context.threads).toBeUndefined();
  expect(f.resources.status.threads).toBe('loading');
  rejectLatest(new Error('new request failed'));
  await afterTurn;
  expect(f.resources.context.threads).toBeUndefined();
  expect(f.resources.status.threads).toBe('new request failed');
});

it('omits the caller from the session read roster', async () => {
  const f = await fixture();
  const self = { identityId: 'agent', kind: 'agent', name: 'Worker', role: 'member' } as const;
  const other = { identityId: 'other', kind: 'human', name: 'Owner', role: 'owner' } as const;
  f.resources.context.roster = { members: [self, other] };
  expect(f.resources.read(true)).toMatchObject({ roster: { members: [other] } });
  expect(f.resources.context.roster.members).toEqual([self, other]);
});
