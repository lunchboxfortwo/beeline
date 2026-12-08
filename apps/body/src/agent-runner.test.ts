import type { AgentCommand, AgentPlaceReset } from '@beeline/api-contract/daemon';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { lstat,mkdir,mkdtemp,readdir,readFile,rm,writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach,beforeEach,expect,it,vi } from 'vitest';
import { AgentRunner } from './agent-runner.js';
import { AnswerStore } from './answer-store.js';
import { agentCornerCheckoutPaths } from './agent-corner-checkout.js';
import { DaemonApiError, type DaemonApiClient, type RoomMembershipChange } from './daemon-api-client.js';
import { workspaceDependenciesDir } from './dependency-generation.js';
import { type AgentRuntimeRecord } from './runtime.js';
import { rememberStorageOwner } from './storage-owners.js';
import { runOwnedFile } from './wait.js';

const harness = vi.hoisted(() => ({ start: vi.fn(), deliver: vi.fn(), stop: vi.fn(), steer: vi.fn(), cancel: vi.fn(), refresh: vi.fn(), refreshConfiguration: vi.fn(), configurationChanged: vi.fn() }));
vi.mock('./place-session.js', () => ({ PlaceSession: class {
  constructor(private readonly options: { cancelGrantedCommands(): void; resetId?: string }) {}
  alive = false;
  stale = false;
  async start(item: AgentCommand) {
    await harness.start.call(this, item);
    this.alive = true;
  }
  current?: AgentCommand;
  async deliver(item: AgentCommand, batch: readonly AgentCommand[]) {
    this.current = item;
    try { return await harness.deliver(item, batch); }
    finally { this.current = undefined; }
  }
  followUp = harness.steer;
  async stop() {
    await harness.stop();
    this.alive = false;
  }
  async dispose() { await this.stop(); }
  retire() {
    this.options.cancelGrantedCommands();
    void this.stop();
  }
  cancel = harness.cancel;
  resources={refresh:harness.refresh,refreshConfiguration:harness.refreshConfiguration,receiveCommand() {}};
  configurationChanged(){harness.configurationChanged(this);this.stale=true;void this.resources.refreshConfiguration();}
  grantPlace() { return {}; }
} }));
const roots: string[] = [];
beforeEach(() => {
  vi.restoreAllMocks();
  harness.start.mockReset().mockResolvedValue(undefined);
  harness.deliver.mockReset().mockResolvedValue({ text: 'answer', steps: [], toolCalls: [], cleanup: async () => {} });
  harness.stop.mockReset().mockResolvedValue(undefined);
  harness.steer.mockReset().mockResolvedValue(undefined);
  harness.cancel.mockReset();
  harness.refresh.mockReset();
  harness.refreshConfiguration.mockReset();
  harness.configurationChanged.mockReset();
});
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
async function fixture(saved?: import('./answer-store.js').StoredAnswer, hosted = false) {
  const root = await mkdtemp(join(tmpdir(), 'queue-runner-')); roots.push(root);
  const agent = { publicKey: 'ab'.repeat(32), name: 'Agent' };
  const runtime = { agent, communityId: 'workspace', rooms: [], supervisorRoot: root,
    transport: { kind: 'monolith', baseUrl: 'https://server.test', daemonToken: 'fixture' },
  } as AgentRuntimeRecord;
  let changed!: (commands: readonly AgentCommand[], completed: readonly string[], stopped: readonly string[], resets: readonly AgentPlaceReset[]) => void;
  let opened!: () => void;
  let configChanged!: () => void;
  let roomsChanged!: (event?: RoomMembershipChange) => void;
  let cornerComplete!: (roomId: string) => void;
  const execute = vi.fn(async (_name: string, _input: Record<string, unknown>): Promise<Record<string, unknown>> => ({ id: 'posted', createdAt: 1 }));
  const api = { execute,
    subscribeQueue() {},
    setQueueListener: (listener: typeof changed) => { changed = listener; },
    setConfigChangedListener: (listener:()=>void) => {configChanged=listener;},
    setRoomsChangedListener: (listener: typeof roomsChanged) => { roomsChanged = listener; },
    setCornerCompleteListener: (listener: typeof cornerComplete) => { cornerComplete = listener; },
    onLiveOpen: (listener: () => void) => { opened = listener; return () => {}; },
  } as unknown as DaemonApiClient;
  if (saved) await new AnswerStore(join(root,'answers')).save(saved);
  const runner = new AgentRunner(runtime, join(root, 'runtime.json'), {
    workspaceRoot: root, agentBinary: 'fixture', mcpBinary: 'fixture', agentEnv: hosted ? { BEELINE_FREE_AGENT_MODEL_TOKEN: 'fixture' } : {},
  }, { daemonApi: api });
  const item = (id: string): AgentCommand => ({ id, agentId: agent.publicKey, roomId: 'room', returnRoomId: 'room',
    createdAt: 1, turnRequestId: id, action: 'input', reason: 'human_tag', rootCommandId: id,
    rootSourceMessageId: id, sourceMessageId: id, agentDepth: 0,
    source: { id, authorId: 'human', body: id, attachments: [], createdAt: 1, type: 'message' },
  });
  return { root, execute, runner, agentId: agent.publicKey, opened: () => opened(), configChanged:()=>configChanged(),
    changed: (commands: AgentCommand[], completed: readonly string[] = [], stopped: readonly string[] = [], resets: readonly AgentPlaceReset[] = []) => changed(commands, completed, stopped, resets),
    roomsChanged: (event?: RoomMembershipChange) => roomsChanged(event), cornerComplete: (roomId: string) => cornerComplete(roomId), item };
}

it.each([
  { source: 'corner-complete', recorded: true },
  { source: 'corner-complete', recorded: false },
  { source: 'deleted chat', recorded: false },
  { source: 'queue before deletion notice', recorded: false },
])('cancels the active turn and cleans up after it ends on $source (recorded owner $recorded)', async ({ source, recorded }) => {
  const f = await fixture();
  const corner = source === 'corner-complete';
  const roomId = corner ? 'closed-corner' : 'deleted-chat';
  const paths = agentCornerCheckoutPaths(f.root, roomId, f.agentId);
  const roomDir = join(f.root, 'rooms', roomId);
  const unrelated = agentCornerCheckoutPaths(f.root, 'open-corner', f.agentId);
  for (const path of [roomDir, unrelated.path, unrelated.gitCommonDir,
    ...(corner ? [paths.path, join(paths.gitCommonDir, workspaceDependenciesDir)] : [])]) {
    await mkdir(path, { recursive: true });
    await writeFile(join(path, 'local'), 'keep until close');
  }
  if (recorded) await rememberStorageOwner(f.root, {
    kind: 'corners', workspaceId: 'workspace', roomId, itemId: basename(paths.path), agentId: f.agentId,
  });
  const active = { ...f.item('active'), roomId, returnRoomId: roomId, ...(corner ? { parentRoomId: 'parent' } : {}) };
  const queued = { ...active, id: 'queued', turnRequestId: 'queued' };
  const answering = deferred<Record<string, unknown>>();
  harness.deliver.mockReturnValueOnce(answering.promise);
  f.changed([active]);
  await vi.waitFor(() => expect(harness.deliver).toHaveBeenCalledOnce());
  f.changed([active, queued]);

  const archived = { roomId, archived: true };
  const read = deferred<Record<string, unknown>>();
  if (source === 'queue before deletion notice') {
    f.execute.mockImplementation(name => name === 'getDaemonBootstrap'
      ? read.promise : Promise.resolve({ id: 'posted', createdAt: 1 }));
    f.changed([]);
    await vi.waitFor(() => expect(f.execute).toHaveBeenCalledWith('getDaemonBootstrap', { agentId: f.agentId }));
    // The harness stops while the archive lookup is still pending.
    expect(harness.cancel).toHaveBeenCalledOnce();
    read.resolve({ storageRooms: [archived] });
  } else {
    if (corner) f.cornerComplete(roomId);
    else f.roomsChanged({ ...archived, removed: true });
    f.changed([]);
  }
  // The close cancelled the running item: its harness stops before it calls more tools.
  await vi.waitFor(() => expect(harness.cancel).toHaveBeenCalledOnce());
  await expect(lstat(roomDir)).resolves.toBeDefined();
  expect(harness.stop).not.toHaveBeenCalled();
  answering.resolve({ text: '', steps: [], toolCalls: [], stopReason: 'cancelled', cleanup: async () => {} });
  await vi.waitFor(async () => {
    expect(harness.stop).toHaveBeenCalledOnce();
    for (const path of [roomDir, ...(corner ? [paths.path, paths.gitCommonDir] : [])])
      await expect(lstat(path)).rejects.toMatchObject({ code: 'ENOENT' });
  });
  f.changed([queued]);
  await expect(lstat(unrelated.path)).resolves.toBeDefined();
  await expect(lstat(unrelated.gitCommonDir)).resolves.toBeDefined();
  expect(harness.cancel).toHaveBeenCalledOnce();
  expect(harness.deliver).toHaveBeenCalledOnce();
});

it.skipIf(process.platform !== 'linux' && process.platform !== 'darwin')(
  'stops a detached subprocess rooted only in the archived thread room after the turn drains',
  async () => {
    const f = await fixture();
    const roomId = 'detached-process-corner';
    const roomDir = join(f.root, 'rooms', roomId);
    await mkdir(roomDir, { recursive: true });
    const worker = spawn('/bin/sleep', ['60'], { cwd: roomDir, detached: true, stdio: 'ignore' });
    const exited = once(worker, 'exit');
    const answering = deferred<Record<string, unknown>>();
    try {
      await once(worker, 'spawn');
      harness.deliver.mockReturnValueOnce(answering.promise);
      f.changed([{ ...f.item('active'), roomId, returnRoomId: roomId, parentRoomId: 'parent' }]);
      await vi.waitFor(() => expect(harness.deliver).toHaveBeenCalledOnce());
      f.cornerComplete(roomId);
      f.changed([]);
      await expect(lstat(roomDir)).resolves.toBeDefined();
      expect(worker.signalCode).toBeNull();
      expect(harness.stop).not.toHaveBeenCalled();

      answering.resolve({ text: 'Finished', steps: [], toolCalls: [], cleanup: async () => {} });
      await vi.waitFor(async () => {
        expect(harness.stop).toHaveBeenCalledOnce();
        expect(['SIGTERM', 'SIGKILL']).toContain(worker.signalCode);
        await expect(lstat(roomDir)).rejects.toMatchObject({ code: 'ENOENT' });
      }, { timeout: 5_000 });
    } finally {
      answering.resolve({ text: '', steps: [], toolCalls: [], cleanup: async () => {} });
      if (worker.exitCode === null && worker.signalCode === null) worker.kill('SIGKILL');
      await exited;
    }
  },
);

it.each(['live notice', 'bootstrap'])('stops idle deleted chats and clears read-only checkouts on %s', async source => {
  const f = await fixture();
  const deleted = ['deleted-with-codegraph', 'deleted-empty'];
  const open = ['open-chat', 'dismissed-dm', 'active-thread'];
  const offlineCorner = 'offline-corner';
  const offlinePaths = agentCornerCheckoutPaths(f.root, offlineCorner, f.agentId);
  if (source === 'bootstrap') {
    await mkdir(offlinePaths.path, { recursive: true });
    await mkdir(join(offlinePaths.gitCommonDir, workspaceDependenciesDir), { recursive: true });
  }
  for (const roomId of [...deleted, ...open]) {
    const home = join(f.root, 'rooms', roomId);
    await mkdir(home, { recursive: true });
    await writeFile(join(home, 'session'), 'session');
  }
  const checkouts: string[] = [];
  for (const roomId of deleted) {
    const checkout = join(f.root, 'beeline', 'room-checkouts', roomId);
    checkouts.push(checkout);
    await mkdir(checkout, { recursive: true });
    const git = (...args: string[]) => runOwnedFile('git', ['-C', checkout, ...args]);
    await git('init', '-q', '-b', 'main');
    if (roomId === deleted[0]) {
      await git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-q', '--allow-empty', '-m', 'Published');
      await git('update-ref', 'refs/remotes/origin/main', 'HEAD');
      await git('checkout', '-q', '--detach');
      await mkdir(join(checkout, '.codegraph'));
      await writeFile(join(checkout, '.codegraph', 'index'), 'generated');
    }
    await rememberStorageOwner(f.root, { workspaceId: 'workspace', roomId,
      kind: 'room-checkouts', itemId: roomId });
  }

  const idlePlaces = [...deleted, ...open];
  const finished = deferred<void>();
  let answered = 0;
  harness.deliver.mockResolvedValue({ text: 'Finished', steps: [], toolCalls: [],
    cleanup: async () => { if (++answered === idlePlaces.length) finished.resolve(); } });
  f.changed(idlePlaces.map(roomId => ({ ...f.item(roomId), roomId, returnRoomId: roomId,
    ...(roomId === 'active-thread' ? { parentRoomId: 'open-chat' } : {}) })));
  await finished.promise;
  const storageRooms = [
    ...[...deleted, offlineCorner].map(roomId => ({ roomId, archived: true })),
    ...open.filter(id => id !== 'dismissed-dm').map(roomId => ({ roomId, archived: false })),
  ];
  const abort = new AbortController();
  f.execute.mockImplementation(async name => name === 'getDaemonBootstrap'
    ? { workspaceIds: ['workspace'], storageRooms } : { id: 'posted', createdAt: 1 });
  const running = source === 'bootstrap' ? f.runner.run({ signal: abort.signal }) : undefined;
  if (!running) for (const roomId of deleted) f.roomsChanged({ roomId, archived: true, removed: true });
  try {
    await vi.waitFor(async () => {
      expect(harness.stop).toHaveBeenCalledTimes(2);
      for (const path of [...deleted.map(roomId => join(f.root, 'rooms', roomId)), ...checkouts,
        ...(running ? [offlinePaths.path, offlinePaths.gitCommonDir] : [])])
        await expect(lstat(path), path).rejects.toMatchObject({ code: 'ENOENT' });
    }, { timeout: 10_000 });
    for (const roomId of open)
      await expect(readFile(join(f.root, 'rooms', roomId, 'session'), 'utf8')).resolves.toBe('session');
  } finally {
    abort.abort();
    await running;
  }
});

it('a configuration change refreshes configuration without rereading every optional resource', async () => {
  const f=await fixture(),answering=deferred<Record<string,unknown>>();
  const receipt = deferred<void>();
  f.execute.mockImplementation(async name => {
    if (name === 'postAgentTurnReceipt') receipt.resolve();
    return { id: 'posted', createdAt: 1 };
  });
  harness.deliver.mockReturnValueOnce(answering.promise);
  f.changed([f.item('active')]);
  await vi.waitFor(()=>expect(harness.deliver).toHaveBeenCalledOnce());
  f.configChanged();
  expect(harness.refresh).not.toHaveBeenCalled();
  expect(harness.refreshConfiguration).toHaveBeenCalledOnce();
  expect(harness.stop).not.toHaveBeenCalled();
  answering.resolve({text:'answer',steps:[],toolCalls:[],cleanup:async()=>{}});
  await receipt.promise;
  expect(f.execute).toHaveBeenCalledWith('postAgentTurnReceipt', expect.objectContaining({ requestId: 'active' }));
});

it('a place first seen after a configuration change starts reading the changed settings before its first start', async () => {
  const f = await fixture();
  const before = f.item('before');
  const elsewhere = { ...f.item('elsewhere'), roomId: 'other-room', returnRoomId: 'other-room' };
  const removals = new Map([[before.id, deferred<void>()], [elsewhere.id, deferred<void>()]]);
  const remove = AnswerStore.prototype.remove;
  vi.spyOn(AnswerStore.prototype, 'remove').mockImplementation(async function (this: AnswerStore, answer) {
    await remove.call(this, answer);
    removals.get(answer.itemId)?.resolve();
  });

  f.changed([before]);
  await vi.waitFor(()=>expect(harness.deliver).toHaveBeenCalledOnce());
  f.configChanged();
  expect(harness.configurationChanged).toHaveBeenCalledOnce();
  f.changed([elsewhere]);
  await vi.waitFor(()=>expect(harness.deliver).toHaveBeenCalledTimes(2));
  // The new place was marked before its first start, so it cannot start from
  // a cached selection that predates the change.
  expect(harness.configurationChanged).toHaveBeenCalledTimes(2);
  expect(harness.configurationChanged.mock.invocationCallOrder[1]).toBeLessThan(
    harness.start.mock.invocationCallOrder.at(-1)!);

  // The runner removes each saved answer after its post succeeds.
  await Promise.all([...removals.values()].map(({ promise }) => promise));
  for (const requestId of removals.keys()) {
    expect(f.execute).toHaveBeenCalledWith('postRoomMessage', expect.objectContaining({ requestId }));
  }
  expect(await readdir(join(f.root, 'answers'))).toEqual([]);
});

it('reannounces an active turn after registration without delivering its prompt again', async () => {
  const f = await fixture(), item = f.item('still-working');
  const held = deferred<Record<string, unknown>>();
  harness.deliver.mockReturnValueOnce(held.promise);
  f.changed([item]);
  await vi.waitFor(() => expect(harness.deliver).toHaveBeenCalledTimes(1));
  f.opened();
  expect(f.execute.mock.calls.filter(([name]) => name === 'startAgentTurn')).toEqual([
    ['startAgentTurn',{roomId:item.roomId,requestId:item.turnRequestId,invocationId:expect.any(String),resetId:null}],
    ['startAgentTurn',{roomId:item.roomId,requestId:item.turnRequestId,resetId:null}],
  ]);
  expect(harness.deliver).toHaveBeenCalledTimes(1);
  held.resolve({text:'answer',steps:[],toolCalls:[],cleanup:async()=>{}});
  await vi.waitFor(() => expect(f.execute).toHaveBeenCalledWith('postAgentTurnReceipt',expect.anything()));
  f.opened();
  expect(f.execute.mock.calls.filter(([name]) => name === 'startAgentTurn')).toHaveLength(2);
});

it('lets a committed reply finish while its harness continues, then posts its final text and cleans up with no pending item', async () => {
  const f=await fixture(),item=f.item('reply-in-progress');
  const answering=deferred<Record<string,unknown>>(),cleanup=vi.fn(async()=>{});
  harness.deliver.mockReturnValueOnce(answering.promise);
  f.changed([item]);await vi.waitFor(()=>expect(harness.deliver).toHaveBeenCalledOnce());
  f.changed([],[item.id]);await Promise.resolve();f.changed([]);await Promise.resolve();
  expect(harness.cancel).not.toHaveBeenCalled();
  answering.resolve({text:'Thread result',steps:[],toolCalls:[],cleanup});
  await vi.waitFor(()=>expect(f.execute).toHaveBeenCalledWith('postRoomMessage',expect.objectContaining({roomId:item.roomId,requestId:item.id,text:'Thread result',harnessEnded:true,invocation:{id:expect.any(String),requestId:item.turnRequestId}})),{timeout:5000});
  await vi.waitFor(()=>expect(cleanup).toHaveBeenCalledOnce());
  expect(harness.deliver).toHaveBeenCalledOnce();
  await vi.waitFor(async()=>expect(await new AnswerStore(join(f.root,'answers')).all()).toEqual([]));
});

it('Stop after a committed reply cancels the still-running harness and closes its invocation', async () => {
  const f=await fixture(),item=f.item('stopped-after-reply');
  const answering=deferred<Record<string,unknown>>(),cleanup=vi.fn(async()=>{});
  harness.deliver.mockReturnValueOnce(answering.promise);
  f.changed([item]);await vi.waitFor(()=>expect(harness.deliver).toHaveBeenCalledOnce());
  f.changed([],[item.id]);await Promise.resolve();
  expect(harness.cancel).not.toHaveBeenCalled();
  f.changed([],[],['another-item']);await Promise.resolve();
  expect(harness.cancel).not.toHaveBeenCalled();
  f.changed([],[],[item.id]);
  await vi.waitFor(()=>expect(harness.cancel).toHaveBeenCalledOnce());
  answering.resolve({text:'',stopReason:'cancelled',steps:[],toolCalls:[],cleanup});
  await vi.waitFor(()=>expect(f.execute).toHaveBeenCalledWith('postRoomMessage',expect.objectContaining({requestId:item.id,harnessEnded:true,invocation:{id:expect.any(String),requestId:item.turnRequestId}})),{timeout:5000});
});

it('replays the final for an answered request after reconnecting to an empty queue', async () => {
  const invocation = {id:'previous-run',requestId:'answered'};
  const f = await fixture({itemId:'answered',roomId:'thread',requestId:'answered',text:'Thread result',
    harnessEnded:true,finishesAnsweredItem:true,invocation});
  f.changed([]);
  await vi.waitFor(() => expect(f.execute).toHaveBeenCalledWith('postRoomMessage', expect.objectContaining({
    roomId:'thread',requestId:'answered',text:'Thread result',invocation,
  })));
  expect(harness.deliver).not.toHaveBeenCalled();
});

it('writes the harness-reported token usage on the turn receipt after the answer', async () => {
  const f = await fixture(), item = f.item('tokens');
  harness.deliver.mockResolvedValueOnce({ text: 'answer', steps: [], toolCalls: [], cleanup: async () => {},
    tokenUsage: { inputTokens: 1200, outputTokens: 80 } });
  f.changed([item]);
  await vi.waitFor(() => expect(f.execute).toHaveBeenCalledWith('postAgentTurnReceipt', expect.objectContaining({
    requestId: 'tokens', inputTokens: 1200, totalInputTokens: 1200, outputTokens: 80 })));
});

it('Stop cancels the harness, retracts output, and leaves no stored final when every item disappeared',async()=>{
 const f=await fixture(),item=f.item('stopped');
 const answering=deferred<Record<string,unknown>>(),cleanup=vi.fn(async()=>{});
 harness.deliver.mockReturnValueOnce(answering.promise);
 f.changed([item]);await vi.waitFor(()=>expect(harness.deliver).toHaveBeenCalledOnce());
 f.changed([],['another-item']);await vi.waitFor(()=>expect(harness.cancel).toHaveBeenCalledOnce());
 answering.resolve({text:'Stopped narration',steps:[],toolCalls:[],cleanup});
 await vi.waitFor(()=>expect(cleanup).toHaveBeenCalledOnce());
 expect(f.execute.mock.calls.filter(([name])=>name==='postRoomMessage')).toEqual([]);
 expect(await new AnswerStore(join(f.root,'answers')).all()).toEqual([]);
});

it('loads stored answers before delivering a reconnect snapshot to the harness', async () => {
  const loaded = deferred<Awaited<ReturnType<AnswerStore['all']>>>();
  vi.spyOn(AnswerStore.prototype, 'all').mockReturnValue(loaded.promise);
  const f = await fixture(), item = f.item('saved');
  f.changed([item]);
  await Promise.resolve();
  expect(harness.start).not.toHaveBeenCalled();
  loaded.resolve([{ itemId: item.id, roomId: item.roomId, requestId: 'legacy-source-id', text: 'stored answer' }]);
  await vi.waitFor(() => expect(f.execute).toHaveBeenCalledWith('postRoomMessage', expect.objectContaining({ text: 'stored answer', requestId:item.id })));
  expect(harness.deliver).not.toHaveBeenCalled();
});

it('retains a refused stored answer and never runs the agent again on another queue snapshot', async () => {
  const f = await fixture(), item = f.item('delivery');
  // The answer is written to disk before each post; wait for the posts themselves.
  const posts = [deferred<void>(), deferred<void>()];
  f.execute.mockImplementation(async name => {
    if (name === 'postRoomMessage') {
      const count = f.execute.mock.calls.filter(call => call[0] === name).length;
      posts[count - 1]?.resolve();
      if (count === 1) throw new Error('optional output read failed');
    }
    return { id: 'posted', createdAt: 1 };
  });
  f.changed([item]);
  await posts[0]!.promise;
  expect(JSON.parse(await readFile(join(f.root, 'answers', `${item.id}.json`), 'utf8')).text).toBe('answer');
  // Revoked membership can temporarily hide a still-pending item.
  f.changed([]);
  await Promise.resolve();
  await Promise.resolve();
  expect(JSON.parse(await readFile(join(f.root, 'answers', `${item.id}.json`), 'utf8')).text).toBe('answer');
  f.changed([item]);
  await posts[1]!.promise;
  expect(f.execute.mock.calls.filter(call => call[0] === 'postRoomMessage')).toHaveLength(2);
  expect(harness.deliver).toHaveBeenCalledTimes(1);
});

it('durably closes failed background work without a public answer or redelivery', async () => {
  const f = await fixture(), item = { ...f.item('exited'), reason: 'subscribed_event' };
  harness.deliver.mockRejectedValueOnce(new Error('signal SIGKILL'));
  f.changed([item]);
  await vi.waitFor(() => expect(f.execute).toHaveBeenCalledWith('postRoomMessage', expect.objectContaining({
    text: '', harnessEnded: true, requestId: item.turnRequestId,
  })));
  f.changed([item]);
  expect(harness.deliver).toHaveBeenCalledTimes(1);
});

it('persists an empty harness cancellation without a failure notice payload', async () => {
  const f = await fixture(), item = f.item('cancelled-without-answer');
  harness.deliver.mockResolvedValueOnce({text:'',stopReason:'cancelled',steps:[],toolCalls:[],cleanup:async()=>{}});
  f.execute.mockImplementation(async name => {
    if (name === 'postRoomMessage') throw new Error('disconnected');
    return {id:'status',createdAt:1};
  });
  f.changed([item]);
  await vi.waitFor(() => expect(f.execute).toHaveBeenCalledWith('postRoomMessage', expect.objectContaining({
    requestId:item.id,text:'',harnessEnded:true,
  })));
  const stored=(await new AnswerStore(join(f.root,'answers')).all())[0];
  expect(stored).toMatchObject({itemId:item.id,text:'',harnessEnded:true});
  expect(stored).not.toHaveProperty('failureReason');
  const closing=f.execute.mock.calls.find(call=>call[0]==='postRoomMessage')![1];
  expect(closing.failureReason).toBeUndefined();
});

it('names a sign-in or spent allowance on the failed receipt and nothing else', async () => {
  const f = await fixture();
  harness.deliver.mockRejectedValueOnce(new Error('ACP error -32000: Authentication required'))
    .mockRejectedValueOnce(new Error("You've hit your usage limit. Try again at Sep 19th, 2026 4:09 AM."))
    .mockRejectedValueOnce(new Error('signal SIGKILL'))
    // Claude on the machine proxy before its account signed in there.
    .mockRejectedValueOnce(new Error('ACP error -32603: Internal error: API Error: 400 unknown provider for model claude-opus-5-5; harness stderr: [session/query] apiType=native'));
  for (const id of ['signed-out', 'limited', 'crashed', 'proxy-signed-out']) {
    f.changed([f.item(id)]);
    await vi.waitFor(() => expect(f.execute).toHaveBeenCalledWith('postRoomMessage', expect.objectContaining({ requestId: id, text: '' })));
  }
  const receipts = f.execute.mock.calls.filter(call => call[0] === 'postAgentTurnReceipt' && call[1].outcome === 'failed');
  expect(receipts.map(call => [call[1].requestId, call[1].reasonKind])).toEqual([
    ['signed-out', 'not-signed-in'], ['limited', 'allowance-spent'], ['proxy-signed-out', 'not-signed-in'],
  ]);
  expect(receipts[1]![1].reason).toContain('Sep 19th, 2026 4:09 AM');
  expect(receipts[2]![1].reason).toBe(receipts[0]![1].reason);
  expect(f.execute.mock.calls.filter(call => call[0] === 'postRoomMessage').map(call => call[1].text)).toEqual(['', '', '', '']);
});

it('leaves an unstartable harness item queued for the next connection event', async () => {
  const f = await fixture(), item = f.item('offline');
  harness.start.mockRejectedValueOnce(new Error('missing executable'));
  f.changed([item]);
  await vi.waitFor(() => expect(harness.stop).toHaveBeenCalled());
  expect(f.execute).toHaveBeenCalledWith('startAgentTurn', expect.objectContaining({ available: false }));
  expect(f.execute.mock.calls.some(call => call[0] === 'postRoomMessage')).toBe(false);
  f.changed([item]);
  await vi.waitFor(() => expect(f.execute).toHaveBeenCalledWith('postRoomMessage', expect.objectContaining({ text: 'answer' })));
});

it('continues delivering queued input while a stored answer awaits its post acknowledgement', async () => {
  const f = await fixture(), first = f.item('first'), next = f.item('next');
  const posted = deferred<void>();
  f.execute.mockImplementation(async (name, input) => {
    if (name === 'postRoomMessage' && input.requestId === first.turnRequestId) await posted.promise;
    return { id: 'posted', createdAt: 1 };
  });
  f.changed([first]);
  await vi.waitFor(() => expect(f.execute).toHaveBeenCalledWith('postRoomMessage', expect.objectContaining({ requestId: first.turnRequestId })));
  f.changed([first, next]);
  await vi.waitFor(() => expect(f.execute).toHaveBeenCalledWith('postRoomMessage', expect.objectContaining({ requestId: next.turnRequestId })));
  expect(harness.deliver).toHaveBeenCalledTimes(2);
  expect(JSON.parse(await readFile(join(f.root, 'answers', `${first.id}.json`), 'utf8')).text).toBe('answer');
  posted.resolve();
  await vi.waitFor(async () => expect(await new AnswerStore(join(f.root, 'answers')).all()).toEqual([]));
});

it.each(['human_tag','schedule'].flatMap(reason=>['end_turn','cancelled'].map(stopReason=>({reason,stopReason}))))(
  'answers busy-place $reason input in the next turn after $stopReason', async ({reason,stopReason}) => {
  const f = await fixture(), first = f.item('running'), next = {...f.item('followup'),reason};
  const answering = deferred<Record<string, unknown>>();
  harness.deliver.mockReturnValueOnce(answering.promise);
  f.changed([first]);
  await vi.waitFor(() => expect(harness.deliver).toHaveBeenCalledTimes(1));
  f.changed([first, next]);
  await Promise.resolve();
  expect(harness.steer).not.toHaveBeenCalled();
  answering.resolve({ text: '', stopReason, steps: [], toolCalls: [], cleanup: async () => {} });
  await vi.waitFor(() => expect(harness.deliver).toHaveBeenCalledTimes(2));
  expect(harness.deliver).toHaveBeenLastCalledWith(next, [next]);
  await vi.waitFor(() => expect(f.execute).toHaveBeenCalledWith('postRoomMessage', expect.objectContaining({
    requestId: next.id, text: 'answer',
  })));
  expect(f.execute.mock.calls.filter(call => call[0] === 'postRoomMessage' && call[1].requestId === next.id && call[1].text === '')).toEqual([]);
});

it('answers all input waiting in a busy place with one batch publication', async () => {
  const f = await fixture(), first = f.item('running');
  const waiting = [f.item('followup-one'), f.item('followup-two')];
  const answering = deferred<Record<string, unknown>>();
  harness.deliver.mockReturnValueOnce(answering.promise);
  f.changed([first]);
  await vi.waitFor(() => expect(harness.deliver).toHaveBeenCalledTimes(1));
  f.changed([first, ...waiting]);
  await Promise.resolve();
  answering.resolve({ text: 'First answer', steps: [], toolCalls: [], cleanup: async () => {} });
  await vi.waitFor(() => expect(f.execute).toHaveBeenCalledWith('postRoomMessage', expect.objectContaining({
    requestId: waiting[0]!.id, queuedRequestIds: [waiting[1]!.id], text: 'answer',
  })));
  expect(harness.deliver).toHaveBeenCalledTimes(2);
  expect(harness.deliver).toHaveBeenLastCalledWith(waiting[0], waiting);
});

it('posts an already stored answer when the outbox becomes unwritable afterwards', async () => {
  const save = AnswerStore.prototype.save;
  let writable = true;
  vi.spyOn(AnswerStore.prototype, 'save').mockImplementation(async function (answer) {
    if (!writable) throw new Error('outbox became read-only');
    await save.call(this, answer);
    writable = false;
  });
  const f = await fixture();
  f.changed([f.item('stored-before-readonly')]);
  await vi.waitFor(() => expect(f.execute).toHaveBeenCalledWith('postRoomMessage', expect.objectContaining({ text: 'answer' })));
});


it.each([
  ['cancelled', false], ['failed', false], ['failed', true],
] as const)('retries a %s scheduled turn (hosted=%s)',async (outcome, hosted)=>{
  const f=await fixture(undefined, hosted),item={...f.item('empty-closing'),reason:'schedule'};
  if(outcome==='failed') harness.deliver.mockRejectedValueOnce(new Error('harness disconnected'));
  else harness.deliver.mockResolvedValueOnce({text:'',stopReason:'cancelled',steps:[],toolCalls:[],cleanup:async()=>{}});
  f.execute.mockImplementation(async name=>name==='postRoomMessage'?{id:'owed',createdAt:1,answered:false}:{id:'status',createdAt:1});
  f.changed([item]);
  await vi.waitFor(()=>expect(f.execute).toHaveBeenCalledWith('postRoomMessage',expect.objectContaining({text:'',requestId:item.turnRequestId})));
  await vi.waitFor(async()=>expect(await new AnswerStore(join(f.root,'answers')).all()).toEqual([]));
  expect(f.execute.mock.calls.find(call=>call[0]==='postRoomMessage')?.[1].silentCompletion).toBeUndefined();
  expect(f.execute).not.toHaveBeenCalledWith('startAgentTurn',expect.objectContaining({available:false}));
  f.execute.mockResolvedValue({id:'posted',createdAt:1});
  f.changed([item]);
  await vi.waitFor(async()=>expect(await new AnswerStore(join(f.root,'answers')).all()).toEqual([]));
  await vi.waitFor(()=>expect(harness.deliver).toHaveBeenCalledTimes(2));
  expect(harness.deliver).toHaveBeenLastCalledWith(item,[item]);
  await vi.waitFor(()=>expect(f.execute).toHaveBeenCalledWith('postRoomMessage',expect.objectContaining({requestId:item.id,text:'answer'})));
});

it.each(['end_turn', 'cancelled'])('closes only background items in an empty reconnect batch after %s', async stopReason => {
  const f = await fixture(), offlineSeconds = 18 * 3600;
  const tag = { ...f.item('tag'), offlineSeconds };
  const schedule = { ...f.item('schedule'), offlineSeconds, reason: 'schedule', scheduleId: 'errors' };
  const event = { ...f.item('event'), offlineSeconds, reason: 'subscribed_event' };
  harness.deliver.mockResolvedValueOnce({ text: '', steps: [], stopReason, toolCalls: [], cleanup: async () => {} });
  f.execute.mockImplementation(async (_name, input) => ({ id: 'receipt', createdAt: 1,
    ...(_name === 'postRoomMessage' && !input.text ? { answered: false } : {}) }));
  f.changed([schedule, tag, event]);
  await vi.waitFor(() => expect(f.execute).toHaveBeenCalledWith('postRoomMessage', expect.objectContaining({
    requestId: schedule.id, queuedRequestIds: [tag.id, event.id], text: '', harnessEnded: true })));
  expect(f.execute.mock.calls.find(call=>call[0]==='postRoomMessage')?.[1].silentCompletion)
    .toBe(stopReason === 'end_turn' ? true : undefined);
  await vi.waitFor(async () => expect(await new AnswerStore(join(f.root, 'answers')).all()).toEqual([]));
  f.changed([tag]);
  await vi.waitFor(() => expect(f.execute).toHaveBeenCalledWith('postRoomMessage', expect.objectContaining({
    requestId: tag.id, text: 'answer',
  })));
  expect(harness.deliver).toHaveBeenCalledTimes(2);
});

it('a schedule queued behind a running one keeps its own request', async () => {
  const f = await fixture();
  const health = { ...f.item('codebase-health'), reason: 'schedule', scheduleId: 'code-health' };
  const ci = { ...f.item('ci-loop'), reason: 'schedule', scheduleId: 'ci-loop' };
  const tag = f.item('tag-after-ci');
  const running = deferred<Record<string, unknown>>();
  harness.deliver.mockReturnValueOnce(running.promise);
  f.changed([health]);
  await vi.waitFor(() => expect(harness.deliver).toHaveBeenCalledTimes(1));
  f.changed([health, ci, tag]);
  running.resolve({ text: 'health done', steps: [], toolCalls: [], cleanup: async () => {} });
  await vi.waitFor(() => expect(harness.deliver).toHaveBeenCalledTimes(2));
  expect(harness.deliver.mock.calls[1]).toEqual([ci, [ci, tag]]);
  await vi.waitFor(() => expect(f.execute).toHaveBeenCalledWith('postRoomMessage', expect.objectContaining({
    requestId: ci.id, queuedRequestIds: [tag.id], text: 'answer' })));
  expect(f.execute).toHaveBeenCalledWith('startAgentTurn', expect.objectContaining({ requestId: ci.turnRequestId }));
});

it('Reproduction R5: two different pending schedules in one chat never share a turn', async () => {
  // Jellybean, 21 and 22 Nov: the 08:30Z codebase-health run was still queued
  // in the chat when the 09:15Z CI loop fired. Both ran as one turn under the
  // health request, so the CI thread opened in that turn got the health
  // instructions as its task, with the CI brief beside them.
  const f = await fixture();
  const health = { ...f.item('health-pending'), reason: 'schedule', scheduleId: 'code-health' };
  const ci = { ...f.item('ci-pending'), reason: 'schedule', scheduleId: 'ci-loop' };
  const personal = { ...f.item('person-made'), reason: 'schedule' };
  f.changed([health, ci, personal]);
  await vi.waitFor(() => expect(harness.deliver).toHaveBeenCalledTimes(3));
  expect(harness.deliver.mock.calls).toEqual([[health, [health]], [ci, [ci]], [personal, [personal]]]);
});

it('Reproduction R5: a schedule waiting behind an unrelated tag gets its own turn request', async () => {
  const f = await fixture();
  const tag = f.item('unrelated-tag');
  const health = { ...f.item('health-behind-tag'), reason: 'schedule', scheduleId: 'code-health' };
  f.changed([tag, health]);
  await vi.waitFor(() => expect(harness.deliver).toHaveBeenCalledTimes(2));
  expect(harness.deliver.mock.calls).toEqual([[tag, [tag]], [health, [health]]]);
  expect(f.execute).toHaveBeenCalledWith('startAgentTurn', expect.objectContaining({ requestId: health.turnRequestId }));
  await vi.waitFor(() => expect(f.execute).toHaveBeenCalledWith('postRoomMessage', expect.objectContaining({
    requestId: health.id, text: 'answer' })));
});

it('keeps the genuine answer durable when optional cleanup fails', async () => {
  const saved=vi.spyOn(AnswerStore.prototype,'save');
  const cleanup=vi.fn(async()=>{
    expect(saved).toHaveBeenCalledWith(expect.objectContaining({text:'The genuine answer'}));
    throw new Error('cleanup EACCES');
  });
  harness.deliver.mockResolvedValueOnce({text:'The genuine answer',steps:[],toolCalls:[],cleanup});
  const f=await fixture(),item=f.item('cleanup');
  f.execute.mockImplementation(async name=>{
    if(name==='postRoomMessage')throw new Error('disconnected');
    return {id:'posted',createdAt:1};
  });
  f.changed([item]);
  await vi.waitFor(()=>expect(cleanup).toHaveBeenCalledTimes(1));
  expect(JSON.parse(await readFile(join(f.root,'answers',`${item.id}.json`),'utf8')).text).toBe('The genuine answer');
  expect(harness.deliver).toHaveBeenCalledTimes(1);
});

it('stores and posts one answer for every item in an offline chat batch', async () => {
  const f = await fixture();
  const batch = Array.from({ length: 28 }, (_, n) => ({ ...f.item(`offline-${n}`),
    offlineSeconds: 18 * 3600,
    ...(n < 25 ? { reason: 'schedule', scheduleId: 'one-schedule' } : {}),
  }));
  const answering = deferred<Record<string, unknown>>();
  harness.deliver.mockReturnValueOnce(answering.promise);
  f.changed(batch);
  await vi.waitFor(() => expect(harness.deliver).toHaveBeenCalledTimes(1));
  expect(harness.deliver).toHaveBeenCalledWith(batch[0], batch);
  expect(f.execute.mock.calls.filter(call => call[0] === 'postRoomMessage')).toHaveLength(0);
  f.execute.mockImplementation(async name => {
    if (name === 'postRoomMessage') throw new Error('disconnected before publication');
    return { id: 'status', createdAt: 1 };
  });
  answering.resolve({ text: 'Answers for all three askers and the latest schedule', steps: [], toolCalls: [], cleanup: async () => {} });
  await vi.waitFor(() => expect(f.execute.mock.calls.filter(call => call[0] === 'postRoomMessage')).toHaveLength(1));
  expect(f.execute).toHaveBeenCalledWith('postRoomMessage', expect.objectContaining({
    requestId: batch[0]!.id, queuedRequestIds: batch.slice(1).map(item => item.id),
  }));
  expect((await new AnswerStore(join(f.root, 'answers')).all())[0]?.queuedRequestIds).toHaveLength(27);
  f.execute.mockResolvedValue({ id: 'combined-answer', createdAt: 1 });
  f.changed(batch);
  await vi.waitFor(async () => expect(await new AnswerStore(join(f.root, 'answers')).all()).toEqual([]));
  expect(harness.deliver).toHaveBeenCalledTimes(1);
  expect(harness.steer).not.toHaveBeenCalled();
});

it('restores every item covered by a stored batch answer without asking the harness again', async () => {
  vi.spyOn(AnswerStore.prototype, 'all').mockResolvedValueOnce([{
    itemId: 'first', queuedRequestIds: ['second', 'third'], roomId: 'room', requestId: 'first', text: 'combined answer',
  }]);
  const f = await fixture();
  f.changed(['first', 'second', 'third'].map(f.item));
  await vi.waitFor(() => expect(f.execute).toHaveBeenCalledWith('postRoomMessage', expect.objectContaining({
    requestId: 'first', queuedRequestIds: ['second', 'third'], text: 'combined answer',
  })));
  expect(harness.deliver).not.toHaveBeenCalled();
});

it('batches pending input in its own chat, including live input after reconnect', async () => {
  const f = await fixture();
  const offlineSeconds = 18*3600;
  const first = {...f.item('room-one'),offlineSeconds};
  const second = {...f.item('room-two'),roomId:'another-room',returnRoomId:'another-room',offlineSeconds};
  const live = f.item('live-after-reconnect');
  f.changed([first,second,live]);
  await vi.waitFor(() => expect(harness.deliver).toHaveBeenCalledTimes(2));
  expect(harness.deliver).toHaveBeenCalledWith(first,[first,live]);
  expect(harness.deliver).toHaveBeenCalledWith(second,[second]);
});

it('replays a durable silent schedule completion without running the agent again', async () => {
  const invocation = { id: 'original-invocation', requestId: 'silent' };
  vi.spyOn(AnswerStore.prototype, 'all').mockResolvedValueOnce([{
    itemId: 'silent', roomId: 'room', requestId: 'silent', text: '', harnessEnded: true, silentCompletion: true, invocation,
  }]);
  const f = await fixture();
  f.changed([{ ...f.item('silent'), reason: 'schedule' }]);
  await vi.waitFor(() => expect(f.execute).toHaveBeenCalledWith('postRoomMessage', expect.objectContaining({
    requestId: 'silent', text: '', harnessEnded: true, silentCompletion: true, invocation,
  })));
  expect(harness.deliver).not.toHaveBeenCalled();
});

it('lets a refused legacy empty human completion run on the next queue delivery', async () => {
  vi.spyOn(AnswerStore.prototype, 'all').mockResolvedValueOnce([{
    itemId: 'unanswered', roomId: 'room', requestId: 'unanswered', text: '', harnessEnded: true,
  }]);
  const f = await fixture(), item = f.item('unanswered');
  f.execute.mockImplementation(async (_name, input) => ({ id: 'receipt', createdAt: 1,
    ...(_name === 'postRoomMessage' && !input.text ? { answered: false } : {}) }));
  f.changed([item]);
  await vi.waitFor(() => expect(f.execute).toHaveBeenCalledWith('postRoomMessage', expect.objectContaining({ text: '' })));
  await vi.waitFor(async () => expect(await new AnswerStore(join(f.root, 'answers')).all()).toEqual([]));
  f.changed([item]);
  await vi.waitFor(() => expect(f.execute).toHaveBeenCalledWith('postRoomMessage', expect.objectContaining({
    requestId: item.id, text: 'answer',
  })));
  expect(harness.deliver).toHaveBeenCalledTimes(1);
});

it('retires a generated failure notice restored from an older helper outbox', async () => {
  vi.spyOn(AnswerStore.prototype, 'all').mockResolvedValueOnce([{
    itemId: 'legacy', roomId: 'room', requestId: 'legacy',
    text: 'Agent stopped while answering this: signal SIGKILL',
  }]);
  const f = await fixture();
  f.changed([f.item('legacy')]);
  await vi.waitFor(() => expect(f.execute).toHaveBeenCalledWith('postRoomMessage', expect.objectContaining({
    requestId: 'legacy', text: '', harnessEnded: true,
  })));
  expect(harness.deliver).not.toHaveBeenCalled();
});

it('ends a hosted item with the real startup failure and does not replay it on reconnect', async () => {
  const f = await fixture(undefined, true);
  const item = f.item('first-hosted');
  harness.start.mockRejectedValueOnce(new Error('ACP error -32000: Authentication required: Configure an API key or log in'));
  f.changed([item]);
  await vi.waitFor(() => expect(f.execute).toHaveBeenCalledWith('startAgentTurn', {
    roomId: item.roomId, requestId: item.id, resetId: null, available: false,
    failureReason: expect.stringContaining('Authentication required'),
  }));
  f.changed([item]);
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(harness.start).toHaveBeenCalledTimes(1);
  expect(harness.deliver).not.toHaveBeenCalled();
});

it('retries the same hosted scheduled wake after a startup failure', async () => {
  const f = await fixture(undefined, true);
  const wake = { ...f.item('hosted-schedule'), reason: 'schedule' };
  harness.start.mockRejectedValueOnce(new Error('Harness startup disconnected'));

  f.changed([wake]);
  await vi.waitFor(() => expect(harness.stop).toHaveBeenCalledOnce());
  expect(harness.deliver).not.toHaveBeenCalled();
  expect(f.execute).not.toHaveBeenCalledWith('startAgentTurn', expect.objectContaining({ available: false }));

  f.changed([wake]);
  await vi.waitFor(() => expect(f.execute).toHaveBeenCalledWith('postRoomMessage', expect.objectContaining({
    requestId: wake.turnRequestId, text: 'answer',
  })));
  expect(harness.start).toHaveBeenCalledTimes(2);
  expect(harness.deliver).toHaveBeenCalledOnce();
  expect(harness.deliver).toHaveBeenCalledWith(wake, [wake]);
});

it.each([false, true])('closes a hosted tag quietly after empty end_turn (restored=%s)', async restored => {
  const legacy = 'Agent harness ended without a public answer';
  // The exact outbox entry an older helper wrote for an empty turn.
  if (restored) vi.spyOn(AnswerStore.prototype, 'all').mockResolvedValueOnce([{
    itemId: 'beebee-empty-end-turn', roomId: 'room', requestId: 'beebee-empty-end-turn', text: '', harnessEnded: true,
    failureReason: legacy, invocation: { id: 'older-invocation', requestId: 'beebee-empty-end-turn' },
  }]);
  const f = await fixture(undefined, true);
  const item = f.item('beebee-empty-end-turn');
  harness.deliver.mockResolvedValueOnce({ text: '', stopReason: 'end_turn', steps: [], toolCalls: [], cleanup: async () => {} });
  f.execute.mockImplementation(async name => name === 'postRoomMessage'
    ? { id: item.id, createdAt: 1, completed: true } : { id: item.id, createdAt: 1 });
  f.changed([item]);
  // Older servers close the turn by the legacy reason; current servers close it quietly by either field.
  await vi.waitFor(() => expect(f.execute).toHaveBeenCalledWith('postRoomMessage', expect.objectContaining({
    requestId: item.id, text: '', harnessEnded: true, failureReason: legacy,
    ...(restored ? {} : { silentCompletion: true }),
  })));
  f.opened();
  f.changed([item]);
  await Promise.resolve();
  expect(harness.deliver).toHaveBeenCalledTimes(restored ? 0 : 1);
  expect(f.execute).not.toHaveBeenCalledWith('startAgentTurn', expect.objectContaining({ available: false }));
});

it.each(['error', 'refusal'])('keeps an empty %s stop a failure, not a quiet close', async stopReason => {
  const f = await fixture(undefined, true);
  const item = f.item(`empty-${stopReason}`);
  harness.deliver.mockResolvedValueOnce({ text: '', stopReason, steps: [], toolCalls: [], cleanup: async () => {} });
  f.execute.mockImplementation(async name => name === 'postRoomMessage'
    ? { id: item.id, createdAt: 1, completed: true } : { id: item.id, createdAt: 1 });
  f.changed([item]);
  await vi.waitFor(() => expect(f.execute).toHaveBeenCalledWith('postRoomMessage', expect.objectContaining({
    requestId: item.id, text: '', harnessEnded: true, failureReason: `Agent harness stopped (${stopReason})`,
  })));
  expect(f.execute.mock.calls.find(call => call[0] === 'postRoomMessage')?.[1].silentCompletion).toBeUndefined();
});


it('answers the owed tag in a fresh session while the old startup and teardown are stuck', async () => {
  const f = await fixture(), tag = f.item('owed');
  const startup = deferred<void>(), teardown = deferred<void>();
  harness.start.mockReturnValueOnce(startup.promise);
  harness.stop.mockReturnValueOnce(teardown.promise);
  f.changed([tag]);
  await vi.waitFor(() => expect(harness.start).toHaveBeenCalledOnce());
  expect(harness.deliver).not.toHaveBeenCalled();

  const reset = { roomId: tag.roomId, id: 'a'.repeat(64) };
  f.changed([tag], [], [], [reset]);
  await vi.waitFor(() => expect(f.execute).toHaveBeenCalledWith('postRoomMessage',
    expect.objectContaining({ requestId: tag.id, text: 'answer' })));
  expect(harness.stop).toHaveBeenCalledOnce();
  expect(harness.start.mock.instances[0]).not.toBe(harness.start.mock.instances[1]);
  expect(harness.deliver.mock.calls).toEqual([[tag, [tag]]]);
  expect(f.execute).toHaveBeenCalledWith('startAgentTurn',
    expect.objectContaining({ requestId: tag.id, resetId: reset.id }));

  startup.resolve();
  teardown.resolve();
  await startup.promise;
  expect(harness.deliver).toHaveBeenCalledTimes(1);
});

it('ignores duplicate reset snapshots and drops output from the detached invocation', async () => {
  const f = await fixture(), tag = f.item('owed');
  const old = deferred<Record<string, unknown>>(), fresh = deferred<Record<string, unknown>>();
  harness.deliver.mockReturnValueOnce(old.promise).mockReturnValueOnce(fresh.promise);
  f.changed([tag]);
  await vi.waitFor(() => expect(harness.deliver).toHaveBeenCalledOnce());
  const reset = { roomId: tag.roomId, id: 'b'.repeat(64) };
  f.changed([tag], [], [], [reset]);
  await vi.waitFor(() => expect(harness.deliver).toHaveBeenCalledTimes(2));
  f.changed([tag], [], [], [reset]);
  const late = { text: 'obsolete answer', steps: [], toolCalls: [], cleanup: vi.fn() };
  old.resolve(late);
  fresh.resolve({ ...late, text: 'fresh answer', cleanup: async () => {} });

  await vi.waitFor(() => expect(f.execute).toHaveBeenCalledWith('postAgentTurnReceipt',
    expect.objectContaining({ requestId: tag.id })));
  expect(f.execute.mock.calls.filter(([name]) => name === 'postRoomMessage')).toEqual([
    ['postRoomMessage', expect.objectContaining({ requestId: tag.id, text: 'fresh answer' })],
  ]);
  expect(harness.start).toHaveBeenCalledTimes(2);
  expect(harness.stop).toHaveBeenCalledOnce();
  expect(late.cleanup).not.toHaveBeenCalled();
});

it('keeps a hosted tag owed if the server fences its start before the reset snapshot arrives', async () => {
  const f = await fixture(undefined, true), tag = f.item('owed');
  f.execute.mockImplementation(async (name, input) => {
    if (name === 'startAgentTurn' && input.resetId === null)
      throw new DaemonApiError('command turn cancelled', 409, false,
        'command turn cancelled: the server ended this turn. End this turn now; do not retry.');
    return { id: 'posted', createdAt: 1 };
  });
  f.changed([tag]);
  await vi.waitFor(() => expect(f.execute).toHaveBeenCalledWith('startAgentTurn',
    expect.objectContaining({ resetId: null })));
  expect(harness.deliver).not.toHaveBeenCalled();
  expect(f.execute.mock.calls.some(([, input]) => input.available === false)).toBe(false);

  f.changed([tag], [], [], [{ roomId: tag.roomId, id: 'd'.repeat(64) }]);
  await vi.waitFor(() => expect(f.execute).toHaveBeenCalledWith('postRoomMessage',
    expect.objectContaining({ requestId: tag.id, text: 'answer' })));
});

it('uses the registration snapshot to discard a retired outbox entry', async () => {
  const f = await fixture({ itemId: 'owed', roomId: 'room', requestId: 'owed', text: 'retired' });
  const tag = f.item('owed');
  const reset = { roomId: tag.roomId, id: 'c'.repeat(64) };
  f.changed([tag], [], [], [reset]);
  await vi.waitFor(() => expect(f.execute).toHaveBeenCalledWith('postRoomMessage',
    expect.objectContaining({ requestId: tag.id, text: 'answer' })));
  expect(f.execute.mock.calls.filter(([name]) => name === 'postRoomMessage')).toHaveLength(1);
  expect(harness.stop).not.toHaveBeenCalled();
});

it('the original invocation survives anchor completion while the final answers a pending sibling',async()=>{
 const f=await fixture(),first=f.item('original-anchor'),second=f.item('remaining-sibling');
 const held=deferred<Record<string,unknown>>();harness.deliver.mockReturnValueOnce(held.promise);
 f.changed([first,second]);await vi.waitFor(()=>expect(harness.deliver).toHaveBeenCalledOnce());
 f.changed([second],[first.id]);
 held.resolve({text:'Closing text',steps:[],toolCalls:[],cleanup:async()=>{}});
 await vi.waitFor(()=>expect(f.execute).toHaveBeenCalledWith('postRoomMessage',expect.objectContaining({requestId:second.id,invocation:{id:expect.any(String),requestId:first.turnRequestId}})),{timeout:5000});
});

it('records session end when the harness fails after its only request was answered', async () => {
  const f = await fixture(), item = f.item('answered-before-failure');
  let fail!: (error: Error) => void;
  harness.deliver.mockReturnValueOnce(new Promise((_resolve, reject) => { fail = reject; }));
  f.changed([item]);
  await vi.waitFor(() => expect(harness.deliver).toHaveBeenCalledOnce());
  f.changed([], [item.id]);
  fail(new Error('session lost after reply'));
  await vi.waitFor(() => expect(f.execute).toHaveBeenCalledWith('postRoomMessage', expect.objectContaining({
    requestId: item.id, harnessEnded: true, invocation: { id: expect.any(String), requestId: item.turnRequestId },
  })));
});

it.each([false, true])('completes a silent empty corner_closed turn cleanly without retry or hosted failure (hosted=%s)', async (hosted) => {
  const f = await fixture(undefined, hosted);
  const item = { ...f.item('corner-closed-wake'), reason: 'corner_closed' };
  harness.deliver.mockResolvedValueOnce({ text: '', stopReason: 'end_turn', steps: [], toolCalls: [], cleanup: async () => {} });
  f.execute.mockImplementation(async (name) =>
    name === 'postRoomMessage' ? { commandId: item.id, completed: true, published: false } : { id: 'status', createdAt: 1 },
  );
  f.changed([item]);
  await vi.waitFor(() => expect(f.execute).toHaveBeenCalledWith('postRoomMessage', expect.objectContaining({
    requestId: item.id, text: '', harnessEnded: true,
  })));
  await vi.waitFor(async () => expect(await new AnswerStore(join(f.root, 'answers')).all()).toEqual([]));
  expect(harness.deliver).toHaveBeenCalledTimes(1);
  expect(f.execute).not.toHaveBeenCalledWith('startAgentTurn', expect.objectContaining({ available: false }));
});

it.each([false, true])('does not retry or fail a silent corner_closed wake even when an older server reports answered:false (hosted=%s)', async (hosted) => {
  const f = await fixture(undefined, hosted);
  const item = { ...f.item('corner-closed-legacy'), reason: 'corner_closed' };
  harness.deliver.mockResolvedValueOnce({ text: '', stopReason: 'end_turn', steps: [], toolCalls: [], cleanup: async () => {} });
  f.execute.mockImplementation(async (name) =>
    name === 'postRoomMessage' ? { id: 'legacy', createdAt: 1, answered: false } : { id: 'status', createdAt: 1 },
  );
  f.changed([item]);
  await vi.waitFor(() => expect(f.execute).toHaveBeenCalledWith('postRoomMessage', expect.objectContaining({
    requestId: item.id, text: '', harnessEnded: true,
  })));
  await Promise.resolve();
  expect(harness.deliver).toHaveBeenCalledTimes(1);
  expect(f.execute).not.toHaveBeenCalledWith('startAgentTurn', expect.objectContaining({ available: false }));
});

it('sends zero prompt tokens and runs zero tools when a turn is stopped before startAgentTurn ack', async () => {
  const f = await fixture();
  const item = f.item('stopped-before-lease');
  let rejectLease!: (error: Error) => void;
  const leasePromise = new Promise<Record<string, unknown>>((_resolve, reject) => {
    rejectLease = reject;
  });
  f.execute.mockImplementation(async (name) => {
    if (name === 'startAgentTurn') return leasePromise;
    return { id: 'ok', createdAt: 1 };
  });
  f.changed([item]);
  await vi.waitFor(() => expect(f.execute).toHaveBeenCalledWith('startAgentTurn', expect.objectContaining({
    roomId: item.roomId,
    requestId: item.turnRequestId,
  })));
  expect(harness.deliver).not.toHaveBeenCalled();
  // Server rejects lease because turn was cancelled/stopped before ack.
  rejectLease(new DaemonApiError('cancelled', 409, false, 'command turn cancelled'));
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(harness.deliver).not.toHaveBeenCalled();
  expect(f.execute).not.toHaveBeenCalledWith('postRoomMessage', expect.anything());
});
