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

vi.mock('./registry-mcp.js', () => ({ brokerRequest: vi.fn(async (_socket, request) => {
  const rpc = JSON.parse(request.line);
  return rpc.id === undefined ? [] : [JSON.stringify({ id: rpc.id, result: rpc.method === 'tools/list' ? { tools: [{ name: 'lookup' }] } : {} })];
}) }));
const roots: string[] = [];
afterEach(async () => { vi.unstubAllEnvs(); vi.clearAllMocks(); for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });

async function fixture(checkout?: () => Promise<string>, reviewer?: { checkout: string; headSha: string }) {
  const root = await mkdtemp(join(tmpdir(), 'session-resources-')); roots.push(root);
  const cachePath = join(root, 'context.json');
  const execute = vi.fn(() => new Promise(() => {}));
  const configured = vi.fn(async () => {});
  const resources = new SessionResources({
    api: { execute } as unknown as DaemonApiClient,
    placeId: reviewer ? 'corner' : 'room', parentRoomId: reviewer ? 'room' : undefined,
    agentId: 'agent', workspaceId: 'workspace', cachePath, brokerSocket: '/fixture',
    configured, checkout,
    checkoutStatus: reviewer && (async () => reviewer.checkout),
    threadRole: reviewer && (() => ({ role: 'reviewer', review: { pullRequestNumber: 42, headSha: reviewer.headSha } })),
  });
  return { resources, execute, configured, cachePath, root };
}

it.each([
  ['long ASCII', join('/work', ...Array(17).fill('nested-checkout-'.padEnd(194, 'x')), 'example'), 24_576],
  ['long JSON-escaped', join('/work', ...Array(19).fill('\u0001'.repeat(207)), 'example'), TOOL_OUTPUT_CAP_BYTES],
] as const)('keeps full checkout fields in both preparation tools with a %s path', async (label, path, detailsBudget) => {
  const checkout = `Checkout ready at ${path} on branch feature/corner-example (target main). HEAD is ${'a'.repeat(40)}.`;
  const reviewHead = 'd'.repeat(40);
  const f = await fixture(async () => checkout, { checkout, headSha: reviewHead });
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
    lifecycle: { lifecycle: 'in-review', checks: 'passing', pr: { number: 42, url: 'https://github.com/o/r/pull/42', title: 'Fix', targetBranch: 'main', headSha: 'c'.repeat(40) } },
  } as never;
  f.resources.status.threads = 'Thread read failed. ' + '\u0001'.repeat(2_000);
  f.resources.status.roster = 'Roster read failed.' + (label === 'long JSON-escaped' ? '\u0001'.repeat(2_000) : '');
  for (const key of ['modelCatalog', 'configuration', 'repository', 'restore', 'grants'] as const) {
    f.resources.status[key] = 'Optional read failed. ' + '\u0001'.repeat(2_000);
  }
  const server = new GrantRunnerServer({} as GrantCommandRunner, async () => checkout,
    async (_place, input) => f.resources.readForTool(input.name, input.cursor, input.prepare === true));
  const endpoint = await server.start();
  vi.stubEnv('BEELINE_GRANT_RUNNER_FILE', '');
  vi.stubEnv('BEELINE_GRANT_RUNNER_URL', endpoint.url);
  vi.stubEnv('BEELINE_GRANT_RUNNER_TOKEN', endpoint.token);
  vi.stubEnv('BEELINE_DAEMON_ROOM_ID', 'room');
  vi.stubEnv('BEELINE_DAEMON_CORNER_ID', 'corner');
  vi.stubEnv('BEELINE_CORNER_REPOSITORY', '1');
  try {
    const cold = await withToolResult(() => callAgentTool('read', { facet: 'session', name: 'details' }, 'cold'));
    expect(Buffer.byteLength(JSON.stringify(cold))).toBeLessThanOrEqual(detailsBudget);
    expect(await boundToolResult(cold, f.root)).toBe(cold);
    expect(JSON.parse(cold.content[0]!.text)).toMatchObject({
      status: { checkout }, thread: { role: 'reviewer', pullRequest: { number: 42, headSha: reviewHead } },
    });
    const prepared = await withToolResult(() => callAgentTool('read', { facet: 'session', name: 'prepare' }, 'prepare'));
    const workspace = await withToolResult(() => callAgentTool('workspace', {}, 'workspace'));
    for (const result of [prepared, workspace]) {
      expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(TOOL_OUTPUT_CAP_BYTES);
      expect(await boundToolResult(result, f.root)).toBe(result);
    }
    const output = prepared.content[0]!.text;
    expect.soft(workspace.content[0]!.text === checkout, 'workspace preserves the full checkout message').toBe(true);
    expect.soft(output.startsWith(`{"status":{"checkout":${JSON.stringify(checkout)},`), 'session puts the full checkout message first').toBe(true);
    expect(JSON.parse(output)).toMatchObject({
      status: { setup: 'ready', roster: expect.stringContaining('Roster read failed.'), threads: expect.stringContaining('Thread read failed.') },
      counts: { grants: 300, resources: 4 },
      details: 'read(facet:session,name:details)',
    });
    const status = await withToolResult(() => callAgentTool('read', { facet: 'session' }, 'status'));
    expect(status).toEqual(prepared);
    expect(output).not.toContain('/work/shared/');
    expect(output).not.toContain(description);
    // Details keep the checkout essentials first, leave out other chats' grants and page the rest.
    const seen = new Set<string>();
    let cursor: { offset: number } | undefined;
    for (let page = 0; page < 300; page++) {
      const details = await withToolResult(() => callAgentTool('read', { facet: 'session', name: 'details', ...(cursor ? { cursor } : {}) }, 'details'));
      expect(Buffer.byteLength(JSON.stringify(details))).toBeLessThanOrEqual(detailsBudget);
      expect(await boundToolResult(details, f.root)).toBe(details);
      const text = details.content[0]!.text;
      expect(text.startsWith(`{"status":{"checkout":${JSON.stringify(checkout)},`)).toBe(true);
      expect(text).not.toContain('elsewhere');
      const body = JSON.parse(text);
      expect(body).toMatchObject({
        thread: { role: 'reviewer', featureBranch: 'feature/corner-example', targetBranch: 'main', pullRequest: { number: 42, headSha: reviewHead } },
        otherGrants: { count: 60, read: 'request_grant(mode:list)' },
      });
      expect(Object.keys(body).slice(0, 2)).toEqual(['status', 'thread']);
      for (const grant of body.grants.grants) seen.add(grant.grantId);
      const next = /offset:(\d+)/.exec(body.omitted?.grants?.next ?? '');
      if (!next) break;
      expect(Number(next[1])).toBeGreaterThan(cursor?.offset ?? 0);
      cursor = { offset: Number(next[1]) };
    }
    expect(seen.size).toBe(300);

    f.resources.context.modelCatalog = [{
      id: 'model', category: 'model',
      options: Array.from({ length: 40 }, (_, index) => ({ id: `model-${index}`, description: 'A model description. '.repeat(100) })),
    }];
    const largeCatalog = await withToolResult(() => callAgentTool('read', { facet: 'session', name: 'details' }, 'large-catalog'));
    expect(Buffer.byteLength(JSON.stringify(largeCatalog))).toBeLessThanOrEqual(detailsBudget);
    expect(await boundToolResult(largeCatalog, f.root)).toBe(largeCatalog);
    const catalog = JSON.parse(largeCatalog.content[0]!.text);
    expect(catalog.status.checkout === checkout).toBe(true);
    expect(catalog.more.modelCatalog.count).toBe(1);
    const entry = await withToolResult(() => callAgentTool('read', { facet: 'session', name: 'details:modelCatalog.0.options' }, 'catalog-page'));
    expect(Buffer.byteLength(JSON.stringify(entry))).toBeLessThanOrEqual(24_576);
    expect(await boundToolResult(entry, f.root)).toBe(entry);
    expect(JSON.parse(entry.content[0]!.text)).toMatchObject({
      count: 40, items: expect.arrayContaining([expect.objectContaining({ id: 'model-0' })]),
    });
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
