import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import type { AgentCommand, DaemonOperationMap } from '@beeline/api-contract/daemon';
import { writePrivateFileAtomically } from './atomic-private-file.js';
import type { DaemonApiClient } from './daemon-api-client.js';
import type { AgentModelConfigOption } from './model-types.js';
import { brokerRequest } from './registry-mcp.js';
import { compactPreparationText, textToolResult, TOOL_OUTPUT_CAP_BYTES } from './tool-output-budget.js';
import type { PreparedCheckout, WorkspaceCheckout } from './workspace-checkout.js';

type Context = {
  modelCatalog: AgentModelConfigOption[];
  configuration: DaemonOperationMap['getAgentConfiguration']['output'];
  roster: DaemonOperationMap['getWorkspaceRoster']['output'];
  repository: DaemonOperationMap['getRoomRepositoryState']['output'];
  restore: DaemonOperationMap['getCornerRestoreState']['output'];
  grants: DaemonOperationMap['listAgentGrants']['output'];
  threads: DaemonOperationMap['listRoomCorners']['output'];
};

const PAGE_SIZE = 12;
const PREVIEW_BYTES = 4_096;
const DETAIL_PREFIX = 'details:';
const SESSION_DETAILS_BUDGET_BYTES = Math.floor(TOOL_OUTPUT_CAP_BYTES * 0.75);

function fitsSessionTool(value: unknown, cap = TOOL_OUTPUT_CAP_BYTES): boolean {
  // Reserve the error flag for preparation failures as part of the MCP envelope.
  return Buffer.byteLength(JSON.stringify({ ...textToolResult(JSON.stringify(value)), isError: true })) <= cap;
}

function detailRead(path: string, offset = 0) {
  return { facet: 'session', name: `${DETAIL_PREFIX}${path}`, ...(offset ? { cursor: { offset } } : {}) };
}

type DetailNotes = Record<string, {
  count?: number;
  counts?: Record<string, number>;
  read: ReturnType<typeof detailRead>;
}>;

function listPreview(values: unknown[], path: string, offset: number, cap: number): unknown[] {
  const items: unknown[] = [];
  for (const value of values.slice(offset, offset + PAGE_SIZE)) {
    const end = offset + items.length + 1;
    if (!fitsSessionTool({ items: [...items, value], count: values.length, offset, next: detailRead(path, end) }, cap)) break;
    items.push(value);
  }
  return items;
}

function preview(value: unknown, path: string, notes: DetailNotes, counts: Record<string, number>,
  offsets: Record<string, number>, duplicates: Record<string, unknown>): unknown {
  if (value === duplicates[path]) return undefined;
  if (Array.isArray(value)) {
    const offset = offsets[path] ?? 0;
    counts[path] = value.length;
    const items = listPreview(value, path, offset, PREVIEW_BYTES);
    const end = offset + items.length;
    if (end < value.length) notes[path] = { count: value.length, read: detailRead(path, end) };
    return items;
  }
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, preview(child, `${path}.${key}`, notes, counts, offsets, duplicates)]));
}

function boundedSession<T extends { checkout?: Partial<WorkspaceCheckout>; thread: { pullRequest?: object } }>(essentials: T,
  context: Record<string, unknown>, offset: number, details: boolean, duplicates: Record<string, unknown>) {
  const sections = Object.entries(context).filter(([, value]) => value !== undefined).map(([key, value]) => {
    const notes: DetailNotes = {};
    const counts: Record<string, number> = {};
    return { key, value: preview(value, key, notes, counts, { 'grants.grants': offset }, duplicates), notes, counts };
  });
  // Reserve the links first so a large section cannot crowd out the way to read another.
  let more: DetailNotes = Object.fromEntries(sections.map(({ key, counts }) => [key, {
    read: detailRead(key === 'grants' ? 'grants.grants' : key),
    ...(Object.keys(counts).length ? { counts } : {}),
  }]));
  const result: Record<string, unknown> = { ...essentials };
  const budget = details && fitsSessionTool({ ...result, more }, SESSION_DETAILS_BUDGET_BYTES)
    ? SESSION_DETAILS_BUDGET_BYTES : TOOL_OUTPUT_CAP_BYTES;
  // Keep a way to retrieve the exact value when the essentials and links alone fill the envelope.
  const pageable = [
    ['thread.pullRequest', 'targetBranch', essentials.thread.pullRequest],
    ['checkout', 'targetBranch', essentials.checkout],
    ['thread.pullRequest', 'url', essentials.thread.pullRequest],
    ['checkout', 'branch', essentials.checkout],
    ['checkout', 'path', essentials.checkout],
  ] as const;
  for (const [section, key, fields] of pageable) {
    if (fitsSessionTool({ ...result, more }, budget)) break;
    if (!fields || Reflect.get(fields, key) === undefined) continue;
    Reflect.deleteProperty(fields, key);
    more[`${section}.${key}`] = { read: detailRead(`${section}.${key}`) };
  }
  for (const { key, value, notes } of sections) {
    const { [key]: _omitted, ...remaining } = more;
    const next = { ...remaining, ...notes };
    if (fitsSessionTool({ ...result, [key]: value, more: next }, budget)) {
      result[key] = value;
      more = next;
    }
  }
  return { result: Object.keys(more).length ? { ...result, more } : result, budget };
}

function readSessionDetail(context: Record<string, unknown>, name: string, offset: number): unknown {
  const path = name.slice(DETAIL_PREFIX.length);
  if (!/^[a-zA-Z0-9.]{1,200}$/.test(path)) throw new Error('Use a session detail name returned by read');
  let value: unknown = context;
  for (const key of path.split('.')) {
    if (!value || typeof value !== 'object' || !Object.hasOwn(value, key)) return { unavailable: path };
    value = (value as Record<string, unknown>)[key];
  }
  if (Array.isArray(value)) {
    const items = listPreview(value, path, offset, SESSION_DETAILS_BUDGET_BYTES);
    const oversized = !items.length && offset < value.length;
    const end = offset + (oversized ? 1 : items.length);
    return {
      items, count: value.length, offset,
      ...(oversized ? { readItem: detailRead(`${path}.${offset}`) } : {}),
      ...(end < value.length ? { next: detailRead(path, end) } : {}),
    };
  }
  if (!offset && fitsSessionTool({ value }, SESSION_DETAILS_BUDGET_BYTES)) return { value };
  if (typeof value === 'string') {
    const text = value.slice(offset, offset + 3_072);
    const end = offset + text.length;
    return { text, offset, count: value.length, ...(end < value.length ? { next: detailRead(path, end) } : {}) };
  }
  if (value && typeof value === 'object') {
    return { fields: Object.keys(value), readField: detailRead(`${path}.<field>`) };
  }
  return { value };
}

/** Exact tool names take precedence so unrelated descriptions do not inflate discovery. */
function toolsMatching(result: unknown, query: unknown): unknown {
  const search = typeof query === 'string' ? query.trim().toLowerCase() : '';
  const list = (result as { tools?: unknown } | null)?.tools;
  if (!search || !Array.isArray(list)) return result;
  const field = (tool: unknown, key: string) => {
    const value = (tool as Record<string, unknown> | null)?.[key];
    return typeof value === 'string' ? value.toLowerCase() : '';
  };
  const exact = list.filter((tool) => field(tool, 'name') === search);
  const terms = search.split(/\s+/);
  const tools = exact.length
    ? exact
    : list.filter((tool) => {
        const text = `${field(tool, 'name')} ${field(tool, 'title')} ${field(tool, 'description')}`;
        return terms.every((term) => text.includes(term));
      });
  return { ...(result as object), tools };
}

export class SessionResources {
  readonly context: Partial<Context> = {};
  private threadsReceivedAt = 0;
  private readonly receivedCommands = new WeakSet<AgentCommand>();
  private commandThreads?: { value: Context['threads']; receivedAt: number };
  private commandTasks?: { value: AgentCommand['tasks']; receivedAt: number };
  readonly status: Partial<Record<keyof Context | 'setup' | 'checkout', string>> = {};
  private preparedCheckout?: WorkspaceCheckout;
  private preparation?: Promise<void>;
  private readonly connections = new Map<string, Promise<string>>();
  private writes = Promise.resolve();
  private rpcId = 0;

  constructor(
    private readonly options: {
      api: DaemonApiClient;
      agentId: string;
      placeId: string;
      workspaceId: string;
      parentRoomId?: string;
      cachePath: string;
      brokerSocket?: string;
      configured(): Promise<void>;
      /** Register the shared checkout now and start it once the home is ready. */
      checkout?(homeReady: Promise<void>): Promise<PreparedCheckout>;
      checkoutStatus?(): Promise<WorkspaceCheckout | undefined>;
      threadRole?(): AgentCommand['threadRole'];
      squireMcp?(input: { tool?: unknown; args?: unknown }): Promise<unknown>;
      /** A fresh configuration read landed. */
      onConfiguration?(value: Context['configuration'] | undefined): void;
    },
  ) {
    // A cache miss or corrupt cache cannot delay the first message. Grants
    // are never restored: the broker and command runner authorize each use.
    void readFile(options.cachePath, 'utf8')
      .then((text) => {
        const cached = JSON.parse(text) as Partial<Context>;
        for (const key of [
          'configuration',
          'roster',
          'repository',
          'restore',
          'modelCatalog',
          'threads',
        ] as const)
          if (!this.context[key] && cached[key])
            Object.assign(this.context, { [key]: cached[key] });
      })
      .catch(() => {});
  }

  receiveCommand(item: AgentCommand): void {
    this.receivedCommands.add(item);
    if (item.threads) this.commandThreads = { value: item.threads, receivedAt: performance.now() };
    this.commandTasks = { value: item.tasks, receivedAt: performance.now() };
  }

  threadsForDelivery(items: readonly AgentCommand[]): Context['threads'] | undefined {
    for (const item of items) if (!this.receivedCommands.has(item)) this.receiveCommand(item);
    return this.commandThreads && this.commandThreads.receivedAt > this.threadsReceivedAt
      ? this.commandThreads.value
      : this.context.threads;
  }

  tasksForDelivery(items: readonly AgentCommand[]): AgentCommand['tasks'] | undefined {
    for (const item of items) if (!this.receivedCommands.has(item)) this.receiveCommand(item);
    return this.commandTasks?.value;
  }

  refresh(): void {
    const { api, agentId, placeId, parentRoomId, workspaceId } = this.options;
    this.refreshConfiguration();
    this.load('roster', () => api.execute('getWorkspaceRoster', { agentId, workspaceId }));
    this.load('repository', () =>
      api.execute('getRoomRepositoryState', { roomId: parentRoomId ?? placeId }),
    );
    this.load('grants', () => api.execute('listAgentGrants', { agentId, roomId: placeId }));
    if (parentRoomId) void this.refreshRestore();
    this.refreshThreads();
  }

  /** The thread's restore state, including its current brief. */
  refreshRestore(): Promise<void> {
    const read = ++this.restoreReads;
    // Only the newest read stores the brief, so an older read finishing late cannot bring back an old brief.
    return this.load(
      'restore',
      () => this.options.api.execute('getCornerRestoreState', { cornerId: this.options.placeId }),
      undefined,
      () => read === this.restoreReads,
    );
  }

  private restoreReads = 0;

  /** Open threads of this place's chat; also re-read after each turn, which may open one. */
  refreshThreads(): Promise<void> {
    const { api, placeId, parentRoomId } = this.options;
    const read = ++this.threadReads;
    return this.load(
      'threads',
      () => api.execute('listRoomCorners', { roomId: parentRoomId ?? placeId, activeOnly: true }),
      () => {
        this.threadsReceivedAt = performance.now();
      },
      () => read === this.threadReads,
    );
  }

  refreshConfiguration(): void {
    const { api, agentId, placeId } = this.options;
    const read = ++this.configurationReads;
    this.load(
      'configuration',
      () => api.execute('getAgentConfiguration', { agentId, roomId: placeId }),
      // Only the newest read speaks for the owner's current choice.
      (value) => {
        if (read === this.configurationReads) this.options.onConfiguration?.(value);
      },
    );
  }

  private configurationReads = 0;
  private threadReads = 0;

  private async load<K extends keyof Context>(
    key: K,
    read: () => Promise<Context[K]>,
    loaded?: (value: Context[K]) => void,
    current: () => boolean = () => true,
  ): Promise<void> {
    this.status[key] = 'loading';
    try {
      const value = await Promise.resolve().then(read);
      if (current()) {
        this.context[key] = value;
        this.status[key] = 'ready';
        this.persist();
        loaded?.(value);
      }
    } catch (error) {
      if (current()) this.status[key] = error instanceof Error ? error.message : String(error);
    }
  }

  prepare(): Promise<void> {
    return (this.preparation ??= this.prepareResources().finally(() => {
      this.preparation = undefined;
    }));
  }

  private async prepareResources(): Promise<void> {
    this.status.setup = 'loading';
    this.preparedCheckout = undefined;
    if (this.options.checkout) this.status.checkout = 'loading';
    try {
      const homeReady = Promise.resolve().then(() => this.options.configured());
      const [, prepared] = await Promise.all([homeReady, this.options.checkout?.(homeReady)]);
      this.preparedCheckout = prepared?.checkout;
      if (prepared) this.status.checkout = prepared.checkout
        ? prepared.checkout.diagnostic ?? 'ready' : 'This place has no repository; there is nothing to check out.';
      if (prepared?.failure) throw new Error(prepared.checkout?.diagnostic, prepared.failure);
      this.status.setup = 'ready';
    } catch (error) {
      const message = compactPreparationText(error);
      this.status.setup = message;
      if (this.options.checkout) this.status.checkout = message;
      throw new Error(message, { cause: error });
    }
  }

  rememberModelCatalog(catalog: AgentModelConfigOption[]): void {
    this.context.modelCatalog = catalog;
    this.persist();
  }

  private persist(): void {
    const { grants: _grants, ...metadata } = this.context;
    const snapshot = JSON.stringify(metadata);
    this.writes = this.writes
      .then(() => writePrivateFileAtomically(this.options.cachePath, snapshot))
      .catch(error => console.warn('[body] optional context cache not written:', error));
  }

  private checkoutAndThread(live?: WorkspaceCheckout) {
    const { restore, configuration, repository } = this.context;
    const pr = restore?.lifecycle?.pr;
    const saved = this.preparedCheckout;
    const { diagnostic: _diagnostic, ...location } = { ...saved, ...live };
    const branch = location.branch ?? restore?.featureBranch;
    const targetBranch = location.targetBranch ?? repository?.targetBranch ?? pr?.targetBranch;
    const current = this.options.threadRole?.();
    const review = current?.review;
    const role = current?.role ?? (restore?.implementerAgentId === this.options.agentId ? 'implementer'
      : configuration?.isReviewer ? 'reviewer' : restore ? 'member' : undefined);
    const number = review?.pullRequestNumber ?? pr?.number;
    const headSha = review?.headSha ?? pr?.headSha;
    const prBase = pr?.number === number ? pr?.targetBranch : undefined;
    const pullRequest = number === undefined ? undefined : {
      number, headSha: headSha === location.headSha ? undefined : headSha,
      url: pr?.number === number ? pr.url : undefined,
      targetBranch: prBase === targetBranch ? undefined : prBase,
    };
    return {
      checkout: location.path || branch || targetBranch ? { ...location, branch, targetBranch } : undefined,
      thread: { role, pullRequest },
    };
  }

  /** Grants asked for in this thread or its chat. */
  private localGrants() {
    const { placeId, parentRoomId, workspaceId } = this.options;
    return this.context.grants?.grants.filter(grant => grant.workspaceId === workspaceId &&
      (grant.roomId === placeId || (grant.roomId === parentRoomId && grant.scope !== 'thread'))) ?? [];
  }

  private detailContext(local = this.localGrants()) {
    const { roster, grants, ...other } = this.context;
    return {
      // The approval card shows the script; the hash and size identify it here.
      grants: grants && { grants: local.map(({ script, ...grant }) => script ? {
        ...grant, script: { path: script.path, bytes: script.bytes, sha256: script.sha256 },
      } : grant) },
      ...other,
      roster: roster && { ...roster, members: roster.members.filter(member => member.identityId !== this.options.agentId) },
    };
  }

  async readForTool(name: unknown, cursor: unknown, prepare: boolean): Promise<unknown> {
    const failure = prepare ? await this.prepare().then(() => undefined, compactPreparationText) : undefined;
    const requestedOffset = (cursor as { offset?: number } | undefined)?.offset ?? 0;
    const offset = Number.isSafeInteger(requestedOffset) && requestedOffset > 0 ? requestedOffset : 0;
    let result: unknown;
    if (typeof name === 'string' && name.startsWith('details:')) {
      const live = /^details:(checkout|thread)(\.|$)/.test(name) ? await this.options.checkoutStatus?.() : undefined;
      result = readSessionDetail({ ...this.detailContext(), ...this.checkoutAndThread(live) }, name, offset);
    } else {
      const details = name === 'details';
      const needsCheckout = details || (failure !== undefined && !this.preparedCheckout);
      result = this.read(details, offset, needsCheckout ? await this.options.checkoutStatus?.() : undefined, failure);
    }
    if (!fitsSessionTool(result)) throw new Error('Session response exceeds the tool output cap. Read a smaller session section.');
    if (failure !== undefined) throw new Error(JSON.stringify(result));
    return result;
  }

  read(details = false, offset = 0, liveCheckout?: WorkspaceCheckout, failure?: string): unknown {
    const status: Record<string, string> = failure === undefined ? {} : { setup: compactPreparationText(failure, 128) };
    const essentials = this.checkoutAndThread(liveCheckout);
    const grants = this.localGrants();
    const otherGrants = (this.context.grants?.grants.length ?? 0) - grants.length;
    const grantCount = otherGrants > 0 ? { otherGrants: { count: otherGrants, read: 'request_grant(mode:list)' } } : {};
    const summary = details ? grantCount : {
      counts: { grants: this.context.grants && grants.length, resources: Object.keys(this.context).length },
      details: 'read(facet:session,name:details)',
    };
    // The initial page already has the checkout facts. The full records are still available on demand.
    const { checkout, thread: { pullRequest } } = essentials;
    const duplicates = {
      'repository.targetBranch': checkout?.targetBranch,
      'restore.featureBranch': checkout?.branch,
      'restore.lifecycle.branch': checkout?.branch,
      'restore.lifecycle.pr.number': pullRequest?.number,
      'restore.lifecycle.pr.url': pullRequest?.url,
      'restore.lifecycle.pr.headSha': pullRequest?.headSha ?? checkout?.headSha,
      'restore.lifecycle.pr.targetBranch': pullRequest?.targetBranch ?? checkout?.targetBranch,
    };
    const { result, budget } = boundedSession({ ...essentials, status, ...summary },
      details ? this.detailContext(grants) : {}, offset, details, duplicates);
    // Measure the MCP text envelope because it escapes the serialized session JSON again.
    for (const [key, value] of Object.entries(this.status)) {
      if (!value || (failure !== undefined && (key === 'setup' || key === 'checkout'))) continue;
      for (const limit of [key === 'setup' ? 512 : 128, 32]) {
        status[key] = compactPreparationText(value, limit);
        if (fitsSessionTool(result, budget)) break;
        delete status[key];
      }
    }
    return result;
  }

  /** Registry routes join the existing app_tool surface as soon as they load. */
  async mcp(
    input: { app?: unknown; tool?: unknown; args?: unknown; query?: unknown },
    turn: { roomId: string; requestId: string },
  ): Promise<unknown> {
    if (input.app === 'registry-mcp:squire' && this.options.squireMcp) {
      const result = await this.options.squireMcp(input);
      return input.tool === undefined ? toolsMatching(result, input.query) : result;
    }
    const route = this.context.configuration?.registryMcpRoutes?.find(
      (candidate) =>
        input.app === `registry-mcp:${candidate.serverName}` || input.app === candidate.target,
    );
    if (!route || !this.options.brokerSocket)
      throw new Error(
        'Registry MCP route is not available yet; read(facet:session,name:details) shows session configuration',
      );
    const send = async (connectionId: string, method: string, params: unknown, id?: number) => {
      const messages = await brokerRequest(this.options.brokerSocket!, {
        connectorId: route.connectorId,
        connectionId,
        turn,
        line: JSON.stringify({
          jsonrpc: '2.0',
          ...(id === undefined ? {} : { id }),
          method,
          params,
        }),
      });
      const reply = messages.map((line) => JSON.parse(line)).find((message) => message.id === id);
      if (reply?.error) throw new Error(String(reply.error.message));
      return reply?.result;
    };
    let connection = this.connections.get(route.connectorId);
    if (!connection) {
      connection = (async () => {
        const id = randomUUID();
        await send(
          id,
          'initialize',
          {
            protocolVersion: '2024-11-05',
            capabilities: {},
            clientInfo: { name: 'beeline-session', version: '1' },
          },
          ++this.rpcId,
        );
        await send(id, 'notifications/initialized', {});
        return id;
      })();
      this.connections.set(route.connectorId, connection);
      void connection.catch(() => {
        this.connections.delete(route.connectorId);
      });
    }
    const connectionId = await connection;
    return input.tool === undefined
      ? toolsMatching(await send(connectionId, 'tools/list', {}, ++this.rpcId), input.query)
      : send(
          connectionId,
          'tools/call',
          { name: input.tool, arguments: input.args ?? {} },
          ++this.rpcId,
        );
  }
}
