import type { AgentCommand } from '@beeline/api-contract/daemon';
import { randomBytes } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { writePrivateFileAtomically } from './atomic-private-file.js';
import type { GrantCommandRunner } from './grant-runner.js';
import { HostMcpAuthError } from './host-mcp-authority.js';
import { compactPreparationText } from './tool-output-budget.js';
import { listen, type Listening } from './wait.js';

export type HostMcpRole = 'room' | 'corner' | 'reviewer';

export interface HostMcpCapability {
  readonly token: string;
  readonly agentId: string;
  readonly placeId: string;
  readonly parentRoomId?: string;
  readonly role: HostMcpRole;
  readonly invocationId: string;
  readonly requestId: string;
  readonly resetId?: string;
  readonly operatorAgent?: boolean;
}

export interface GrantRunnerEndpoint {
  url: string;
  token: string;
  invocationId?: string;
}

export type SessionToolInput = {
  action?: unknown;
  prepare?: unknown;
  name?: unknown;
  app?: unknown;
  tool?: unknown;
  args?: unknown;
  operation?: unknown;
  commandId?: unknown;
  requestId?: unknown;
  input?: unknown;
  bytesBase64?: unknown;
  mime?: unknown;
  title?: unknown;
  page?: unknown;
  shareId?: unknown;
  roomId?: unknown;
  invocationId?: unknown;
};

/**
 * The loopback door the in-sandbox MCP server knocks on. bubblewrap shares the
 * network namespace (see `bwrap-sandbox.ts`), so 127.0.0.1 reaches the daemon;
 * per-place session keys, bound to one invocation at a time, keep turns isolated by
 * (agentId, placeId, role, invocationId) without exposing BEELINE_DAEMON_TOKEN.
 */
export class GrantRunnerServer {
  private server?: Listening;
  private endpoint?: GrantRunnerEndpoint;
  private readonly capabilities = new Map<string, HostMcpCapability>();
  private readonly activePlaceToken = new Map<string, string>();
  private readonly keySessions = new Map<string, object | undefined>();

  constructor(
    private readonly runner: GrantCommandRunner,
    /** The `workspace` tool: the agent's own checkout, made only when it asks. */
    private readonly workspace?: (placeId: string, parentRoomId?: string) => Promise<string>,
    private readonly session?: (
      placeId: string,
      input: SessionToolInput,
      capability?: HostMcpCapability,
    ) => Promise<unknown>,
    private readonly currentSession?: (placeId: string, resetId: string | string[] | undefined) => boolean,
    private readonly options?: { requireCapability?: boolean },
  ) {}

  /** Bind the place's session key to a new turn. The key lasts as long as the
   *  harness session (`session` is that session's harness client), so a session that keeps
   *  running between turns keeps working; only the invocation it acts for changes.
   *  A new harness session, or a place whose key was revoked, gets a new key. */
  bindCapability(
    scope: Omit<HostMcpCapability, 'token'>,
    session?: object,
  ): GrantRunnerEndpoint {
    if (!this.endpoint) throw new Error('Grant runner server is not listening');
    if (this.keySessions.get(scope.placeId) !== session) this.revokeCapability(scope.placeId);
    this.keySessions.set(scope.placeId, session);
    const token = this.activePlaceToken.get(scope.placeId) ?? randomBytes(32).toString('base64url');
    this.capabilities.set(token, { ...scope, token });
    this.activePlaceToken.set(scope.placeId, token);
    return { url: this.endpoint.url, token, invocationId: scope.invocationId };
  }

  /**
   * Bind the place's session key to one turn and hand it to the harness through
   * the place's capability file. `current` says whether the turn should still be
   * served (not stopped, reset or archived); it is checked before binding and after
   * the write, and a turn that ended meanwhile releases only its own binding and file.
   */
  async publishTurn(
    place: { capabilityFile: string; resetId?: string; session: { client?: object } },
    agentId: string,
    item: AgentCommand,
    invocationId: string,
    current: () => boolean,
  ): Promise<void> {
    if (!current()) return;
    const { parentRoomId, operatorAgent } = item;
    const key = this.bindCapability({
      agentId,
      placeId: item.roomId,
      ...(parentRoomId ? { parentRoomId } : {}),
      role: !parentRoomId ? 'room' : item.threadRole?.role === 'reviewer' ? 'reviewer' : 'corner',
      invocationId,
      requestId: item.turnRequestId,
      ...(place.resetId ? { resetId: place.resetId } : {}),
      ...(operatorAgent ? { operatorAgent } : {}),
    }, place.session.client);
    await writePrivateFileAtomically(place.capabilityFile, JSON.stringify(key));
    if (current()) return;
    this.unbindCapability(item.roomId, invocationId);
    await rm(place.capabilityFile, { force: true }).catch(() => undefined);
  }

  /** End or stop a turn: the place keeps its key, but the key acts for no
   *  invocation until the next `bindCapability`, so calls between turns are refused. */
  unbindCapability(placeId: string, invocationId?: string): void {
    const token = this.activePlaceToken.get(placeId);
    if (token && (!invocationId || this.capabilities.get(token)?.invocationId === invocationId))
      this.capabilities.delete(token);
  }

  /** Drop the place's key (chat reset, archive, retire); the next turn gets a new key. */
  revokeCapability(placeId: string): void {
    this.unbindCapability(placeId);
    this.activePlaceToken.delete(placeId);
    this.keySessions.delete(placeId);
  }

  /** Verifies that a capability token has not been revoked or replaced. */
  private isLiveCapability(bearer: string | undefined, expected: HostMcpCapability): boolean {
    if (!bearer) return false;
    const live = this.capabilities.get(bearer);
    return (
      live !== undefined &&
      live.invocationId === expected.invocationId &&
      live.placeId === expected.placeId &&
      this.activePlaceToken.get(expected.placeId) === bearer
    );
  }

  async start(): Promise<GrantRunnerEndpoint> {
    if (this.endpoint) return this.endpoint;
    const token = randomBytes(32).toString('base64url');
    const server = createServer((request, response) => void this.handle(request, response, token));
    const listening = await listen(server, { port: 0, host: '127.0.0.1' });
    server.unref?.();
    const address = server.address() as AddressInfo;
    this.server = listening;
    this.endpoint = { url: `http://127.0.0.1:${address.port}`, token };
    return this.endpoint;
  }

  async close(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    this.endpoint = undefined;
    this.capabilities.clear();
    this.activePlaceToken.clear();
    await server?.close();
  }

  private async handle(
    request: import('node:http').IncomingMessage,
    response: import('node:http').ServerResponse,
    token: string,
  ): Promise<void> {
    const { headers, method, url } = request;
    const send = (status: number, body: unknown) => {
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(body));
    };
    const bearer = headers.authorization?.match(/^Bearer (.*)$/s)?.[1];
    const capability = bearer ? this.capabilities.get(bearer) : undefined;
    if (!capability && (this.options?.requireCapability || bearer !== token)) {
      return send(401, {
        error: this.options?.requireCapability
          ? 'capability expired or revoked'
          : 'grant runner token required',
      });
    }
    if (
      method !== 'POST' || !['/run', '/workspace', '/session', '/secrets'].includes(url ?? '')
    ) {
      return send(404, { error: 'not found' });
    }
    response.writeHead(200, { 'content-type': 'application/x-ndjson' });
    response.flushHeaders();
    const frame = (value: unknown) => {
      if (!response.destroyed && !response.writableEnded)
        response.write(`${JSON.stringify(value)}\n`);
    };
    const finish = (status: number, value: unknown) => {
      frame({ type: 'result', status, value });
      response.end();
    };
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      let parsed: unknown;
      try {
        parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        throw new Error('invalid JSON request body');
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
        throw new Error('invalid JSON request body');
      const body = parsed as Record<string, any>;
      const requestedPlaceId = url === '/run' || url === '/secrets' ? body.roomId : body.placeId;
      if (capability) {
        // Capability-bound endpoint: never trust a caller-supplied place, invocation,
        // reset generation, or agent identity to cross boundaries.
        if (typeof requestedPlaceId === 'string' && requestedPlaceId && requestedPlaceId !== capability.placeId) {
          return finish(403, { error: 'capability is bound to another place' });
        }
        // The key lasts the whole session; each call must name the turn it acts for.
        if (body.invocationId !== capability.invocationId) {
          return finish(403, { error: 'capability invocation mismatch' });
        }
        const resetHeader = headers['x-beeline-place-reset'];
        const normalizedReset = Array.isArray(resetHeader) ? resetHeader[0] : resetHeader;
        if (normalizedReset && capability.resetId !== normalizedReset) {
          return finish(403, { error: 'session reset revoked capability' });
        }
        const inputAgentId = body.action === 'operation' ? body.input?.agentId : undefined;
        if (
          url === '/session' &&
          typeof inputAgentId === 'string' && inputAgentId !== capability.agentId
        ) {
          return finish(403, { error: 'capability agent mismatch' });
        }
      }
      // Revalidate capability immediately before dispatch across all routes so
      // a revocation or turn replacement during body streaming cannot execute.
      if (capability && !this.isLiveCapability(bearer, capability)) {
        return finish(401, { error: 'capability expired or revoked' });
      }
      const placeId = capability ? capability.placeId : requestedPlaceId;
      if (typeof placeId === 'string' && this.currentSession &&
          !this.currentSession(placeId, headers['x-beeline-place-reset']))
        throw new Error('this daemon is not serving that chat');
      if (url === '/session') {
        if (!this.session || typeof placeId !== 'string')
          throw new Error('Session tools unavailable');
        return finish(200, await this.session(placeId, body, capability));
      }
      if (url === '/workspace') {
        if (!this.workspace || typeof placeId !== 'string')
          throw new Error('workspace is unavailable here');
        const { parentRoomId } = body;
        const suppliedParent = typeof parentRoomId === 'string' ? parentRoomId || undefined : undefined;
        if (capability && suppliedParent && suppliedParent !== capability.parentRoomId) {
          return finish(403, { error: 'capability parent room mismatch' });
        }
        const text = await this.workspace(placeId, capability?.parentRoomId ?? suppliedParent);
        return finish(200, { text });
      }
      if (url === '/secrets') {
        if (body.action === 'store') {
          await this.runner.storeSecret({ roomId: placeId, name: body.name, value: body.value });
          return finish(200, { ok: true });
        }
        if (body.action === 'has')
          return finish(200, { present: await this.runner.hasSecret({ roomId: placeId, name: body.name }) });
        throw new Error('secrets action must be store or has');
      }
      const { argv, stdin, secrets } = body;
      finish(200, await this.runner.run({ roomId: placeId, argv, stdin, secrets },
        (output) => frame({ type: 'output', ...output }),
      ));
    } catch (error) {
      if (error instanceof HostMcpAuthError) return finish(error.status, { error: error.message });
      if (url === '/workspace')
        return finish(200, { text: `The checkout could not be made: ${compactPreparationText(error)}` });
      finish(400, { error: error instanceof Error ? error.message : String(error) });
    }
  }
}
