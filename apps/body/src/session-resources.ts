import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import type { AgentCommand, DaemonOperationMap } from '@beeline/api-contract/daemon';
import { writePrivateFileAtomically } from './atomic-private-file.js';
import type { DaemonApiClient } from './daemon-api-client.js';
import type { AgentModelConfigOption } from './model-types.js';
import { brokerRequest } from './registry-mcp.js';
import { compactPreparationText, textToolResult, TOOL_OUTPUT_CAP_BYTES } from './tool-output-budget.js';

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
  return Buffer.byteLength(JSON.stringify(textToolResult(JSON.stringify(value)))) <= cap;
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

function preview(value: unknown, path: string, notes: DetailNotes, counts: Record<string, number>, offsets: Record<string, number>): unknown {
  if (Array.isArray(value)) {
    const offset = offsets[path] ?? 0;
    counts[path] = value.length;
    const items = listPreview(value, path, offset, PREVIEW_BYTES);
    const end = offset + items.length;
    if (end < value.length) notes[path] = { count: value.length, read: detailRead(path, end) };
    return items;
  }
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, preview(child, `${path}.${key}`, notes, counts, offsets)]));
}

function boundedSessionDetails(essentials: object, context: Record<string, unknown>, offsets: Record<string, number>, budget: number): Record<string, unknown> {
  const sections = Object.entries(context).filter(([, value]) => value !== undefined).map(([key, value]) => {
    const notes: DetailNotes = {};
    const counts: Record<string, number> = {};
    return { key, value: preview(value, key, notes, counts, offsets), notes, counts };
  });
  // Reserve the links first so a large section cannot crowd out the way to read another.
  let more: DetailNotes = Object.fromEntries(sections.map(({ key, counts }) => [key, {
    read: detailRead(key),
    ...(Object.keys(counts).length ? { counts } : {}),
  }]));
  const result: Record<string, unknown> = { ...essentials };
  for (const { key, value, notes } of sections) {
    const { [key]: _omitted, ...remaining } = more;
    const next = { ...remaining, ...notes };
    if (fitsSessionTool({ ...result, [key]: value, more: next }, budget)) {
      result[key] = value;
      more = next;
    }
  }
  return Object.keys(more).length ? { ...result, more } : result;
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
      checkout?(homeReady: Promise<void>): Promise<string>;
      checkoutStatus?(): Promise<string | undefined>;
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
    if (this.options.checkout) this.status.checkout = 'loading';
    try {
      const homeReady = Promise.resolve().then(() => this.options.configured());
      const [, checkout] = await Promise.all([homeReady, this.options.checkout?.(homeReady)]);
      if (checkout !== undefined) this.status.checkout = checkout;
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

  /** Role, branches and pull request of this thread; listed right after the checkout line. */
  private thread() {
    const { restore, configuration, repository } = this.context;
    const pr = restore?.lifecycle?.pr;
    const current = this.options.threadRole?.();
    const review = current?.review;
    const role = current?.role ?? (restore?.implementerAgentId === this.options.agentId ? 'implementer'
      : configuration?.isReviewer ? 'reviewer' : restore ? 'member' : undefined);
    return {
      role,
      featureBranch: restore?.featureBranch,
      targetBranch: pr?.targetBranch ?? repository?.targetBranch,
      pullRequest: review ? {
        number: review.pullRequestNumber, headSha: review.headSha,
        url: pr?.number === review.pullRequestNumber ? pr.url : undefined,
      } : pr && { number: pr.number, headSha: pr.headSha, url: pr.url },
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
    if (prepare) await this.prepare();
    const offset = (cursor as { offset?: number } | undefined)?.offset ?? 0;
    if (typeof name === 'string' && name.startsWith('details:')) {
      return readSessionDetail(this.detailContext(), name, Number.isSafeInteger(offset) && offset > 0 ? offset : 0);
    }
    const details = name === 'details';
    return this.read(details, offset, details ? await this.options.checkoutStatus?.() : undefined);
  }

  read(details = false, offset = 0, liveCheckout?: string): unknown {
    const { checkout, setup, ...optional } = this.status;
    const status: Record<string, string | undefined> = { checkout: liveCheckout ?? checkout };
    const essentials = { status, thread: this.thread() };
    const grants = this.localGrants();
    const otherGrants = (this.context.grants?.grants.length ?? 0) - grants.length;
    const grantCount = otherGrants > 0 ? { otherGrants: { count: otherGrants, read: 'request_grant(mode:list)' } } : {};
    // Allow extra room only when JSON escaping makes the full checkout exceed the details budget.
    const budget = details && fitsSessionTool(essentials, SESSION_DETAILS_BUDGET_BYTES)
      ? SESSION_DETAILS_BUDGET_BYTES : TOOL_OUTPUT_CAP_BYTES;
    const result = details
      ? boundedSessionDetails({ ...essentials, ...grantCount }, this.detailContext(grants), { 'grants.grants': offset }, budget)
      : {
          ...essentials,
          counts: { grants: this.context.grants && grants.length, resources: Object.keys(this.context).length },
          details: 'read(facet:session,name:details)',
        };
    // Measure the MCP text envelope because it escapes the serialized session JSON again.
    for (const [key, value] of Object.entries({ setup, ...optional })) {
      if (!value) continue;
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
