import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import type { AgentCommand, DaemonOperationMap } from '@beeline/api-contract/daemon';
import { writePrivateFileAtomically } from './atomic-private-file.js';
import type { DaemonApiClient } from './daemon-api-client.js';
import type { AgentModelConfigOption } from './model-types.js';
import { brokerRequest } from './registry-mcp.js';
import { boundedSessionDetails, detailRead, fitsSessionTool, readSessionDetail, SESSION_DETAILS_BUDGET_BYTES } from './session-context-view.js';
import { compactPreparationText, TOOL_OUTPUT_CAP_BYTES } from './tool-output-budget.js';

type Context = {
  modelCatalog: AgentModelConfigOption[];
  configuration: DaemonOperationMap['getAgentConfiguration']['output'];
  roster: DaemonOperationMap['getWorkspaceRoster']['output'];
  repository: DaemonOperationMap['getRoomRepositoryState']['output'];
  restore: DaemonOperationMap['getCornerRestoreState']['output'];
  grants: DaemonOperationMap['listAgentGrants']['output'];
  threads: DaemonOperationMap['listRoomCorners']['output'];
};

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

  private detailContext() {
    const { roster, grants } = this.context;
    return {
      ...this.context,
      roster: roster && { ...roster, members: roster.members.filter(member => member.identityId !== this.options.agentId) },
      // The approval card shows the script; the hash and size identify it here.
      grants: grants && { grants: this.localGrants().map(({ script, ...grant }) => script ? {
        ...grant, script: { path: script.path, bytes: script.bytes, sha256: script.sha256 },
      } : grant) },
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

  /**
   * The full session context, bounded to the tool output cap. Grants from other
   * chats and threads are left out (request_grant mode:list shows every grant),
   * and each list keeps as many entries as fit, with a count and where to read the rest.
   */
  private details(offset: number, liveCheckout?: string): unknown {
    const { checkout: preparedCheckout, setup, ...optional } = this.status;
    const checkout = liveCheckout ?? preparedCheckout;
    const context = this.detailContext();
    const { roster, grants, configuration, threads, ...rest } = context;
    const local = grants?.grants ?? [];
    const start = Math.min(Math.max(0, Math.trunc(offset) || 0), local.length);
    const lists = {
      grants: local.slice(start),
      members: roster?.members ?? [],
      threads: threads?.corners ?? [],
      commands: configuration?.commands ?? [],
    };
    const shown = Object.fromEntries(Object.entries(lists).map(([key, list]) => [key, list.length])) as Record<keyof typeof lists, number>;
    const omitted: Record<string, unknown> = {};
    const listPaths = { members: 'roster.members', threads: 'threads.corners', commands: 'configuration.commands' };
    const otherGrants = (this.context.grants?.grants.length ?? 0) - local.length;
    const thread = this.thread();
    const grantCount = otherGrants > 0 ? { otherGrants: { count: otherGrants, read: 'request_grant(mode:list)' } } : {};
    const essentials = { status: { checkout }, thread, ...grantCount };
    // Keep the full checkout even when JSON escaping makes the essentials exceed the details budget.
    const budget = fitsSessionTool(essentials, SESSION_DETAILS_BUDGET_BYTES)
      ? SESSION_DETAILS_BUDGET_BYTES : TOOL_OUTPUT_CAP_BYTES;
    // Read errors keep their full text unless they alone would overflow the cap.
    let statusLimit: number | undefined;
    const build = () => {
      for (const key of Object.keys(lists) as (keyof typeof lists)[]) {
        const hidden = lists[key].length - shown[key];
        if (key === 'grants' && (hidden || start)) omitted.grants = {
          shown: `${start}-${start + shown.grants} of ${local.length}`,
          ...(hidden ? { next: `read(facet:session,name:details,cursor:{offset:${start + shown.grants}})` } : {}),
        };
        else if (key !== 'grants' && hidden) omitted[key] = {
          shown: shown[key], total: lists[key].length, read: detailRead(listPaths[key], shown[key]),
        };
        else delete omitted[key];
      }
      return {
        ...essentials,
        status: {
          checkout,
          ...Object.fromEntries(Object.entries({ setup, ...optional })
            .map(([key, value]) => [key, value && statusLimit ? compactPreparationText(value, statusLimit) : value])),
        },
        ...(Object.keys(omitted).length ? { omitted } : {}),
        ...rest,
        configuration: configuration && { ...configuration, commands: lists.commands.slice(0, shown.commands) },
        threads: threads && { ...threads, corners: lists.threads.slice(0, shown.threads) },
        grants: grants && { grants: lists.grants.slice(0, shown.grants) },
        roster: roster && { ...roster, members: lists.members.slice(0, shown.members) },
      };
    };
    const fits = () => fitsSessionTool(build(), budget);
    // Shorten the least useful lists first; each keeps the longest prefix that fits.
    const shorten = (key: keyof typeof lists) => {
      if (fits()) return;
      let low = 0;
      let high = lists[key].length;
      while (low < high) {
        shown[key] = Math.ceil((low + high) / 2);
        if (fits()) low = shown[key];
        else high = shown[key] - 1;
      }
      shown[key] = low;
    };
    for (const key of ['commands', 'members', 'threads'] as const) shorten(key);
    for (const limit of [512, 128, 32]) {
      if (fits()) break;
      statusLimit = limit;
    }
    shorten('grants');
    const result = build();
    if (fitsSessionTool(result, budget) && (shown.grants || start === local.length)) return result;
    // A large catalog, check rollup or individual grant can outgrow the main lists' budget.
    return boundedSessionDetails({ status: { checkout, setup: setup && compactPreparationText(setup, 32) }, thread, ...grantCount },
      context, { 'grants.grants': start }, budget);
  }

  read(details = false, offset = 0, liveCheckout?: string): unknown {
    if (details) return this.details(offset, liveCheckout);
    const { checkout, setup, ...optional } = this.status;
    const status: Record<string, string | undefined> = { checkout };
    const summary = {
      status,
      thread: this.thread(),
      counts: {
        grants: this.context.grants && this.localGrants().length,
        resources: Object.keys(this.context).length,
      },
      details: 'read(facet:session,name:details)',
    };
    // Measure the MCP text envelope because it escapes the serialized session JSON again.
    for (const [key, value] of Object.entries({ setup, ...optional })) {
      if (!value) continue;
      for (const limit of [key === 'setup' ? 512 : 128, 32]) {
        status[key] = compactPreparationText(value, limit);
        if (fitsSessionTool(summary)) break;
        delete status[key];
      }
    }
    return summary;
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
