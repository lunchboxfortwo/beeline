import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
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
  details?: unknown;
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
 * per-invocation capability tokens keep turns isolated by
 * (agentId, placeId, role, invocationId) without exposing BEELINE_DAEMON_TOKEN.
 */
export class GrantRunnerServer {
  private server?: Listening;
  private endpoint?: GrantRunnerEndpoint;
  private readonly capabilities = new Map<string, HostMcpCapability>();
  private readonly activePlaceToken = new Map<string, string>();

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

  /** Mint a per-invocation capability bound to (agentId, placeId, role, invocationId),
   *  immediately revoking any prior invocation for the same place. */
  mintCapability(scope: Omit<HostMcpCapability, 'token'>): GrantRunnerEndpoint & { capability: HostMcpCapability } {
    if (!this.endpoint) throw new Error('Grant runner server is not listening');
    this.revokeCapability(scope.placeId);
    const token = randomBytes(32).toString('base64url');
    const capability: HostMcpCapability = { ...scope, token };
    this.capabilities.set(token, capability);
    this.activePlaceToken.set(scope.placeId, token);
    return {
      url: this.endpoint.url,
      token,
      invocationId: capability.invocationId,
      capability,
    };
  }

  /** Revoke the active capability for a place (optionally scoped to one invocation). */
  revokeCapability(placeId: string, invocationId?: string): void {
    const token = this.activePlaceToken.get(placeId);
    if (!token) return;
    const current = this.capabilities.get(token);
    if (invocationId && current && current.invocationId !== invocationId) return;
    this.capabilities.delete(token);
    this.activePlaceToken.delete(placeId);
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
    const server = createServer((request, response) => {
      void this.handle(request, response, token);
    });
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
    const send = (status: number, body: unknown) => {
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(body));
    };
    const authHeader = request.headers.authorization;
    const bearer = typeof authHeader === 'string' && authHeader.startsWith('Bearer ')
      ? authHeader.slice(7)
      : undefined;
    const capability = bearer ? this.capabilities.get(bearer) : undefined;
    if (!capability && (this.options?.requireCapability || bearer !== token)) {
      send(401, {
        error: this.options?.requireCapability
          ? 'capability expired or revoked'
          : 'grant runner token required',
      });
      return;
    }
    if (
      request.method !== 'POST' ||
      !['/run', '/workspace', '/session'].includes(request.url ?? '')
    ) {
      send(404, { error: 'not found' });
      return;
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
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const requestedPlaceId = request.url === '/run' ? body.roomId : body.placeId;
      if (capability) {
        // Capability-bound endpoint: never trust a caller-supplied place, invocation,
        // reset generation, or agent identity to cross boundaries.
        if (typeof requestedPlaceId === 'string' && requestedPlaceId && requestedPlaceId !== capability.placeId) {
          finish(403, { error: 'capability is bound to another place' });
          return;
        }
        if (typeof body.invocationId === 'string' && body.invocationId !== capability.invocationId) {
          finish(403, { error: 'capability invocation mismatch' });
          return;
        }
        const resetHeader = request.headers['x-beeline-place-reset'];
        const normalizedReset = Array.isArray(resetHeader) ? resetHeader[0] : resetHeader;
        if (normalizedReset && capability.resetId !== normalizedReset) {
          finish(403, { error: 'session reset revoked capability' });
          return;
        }
        if (
          request.url === '/session' &&
          body.action === 'operation' &&
          body.input &&
          typeof body.input === 'object' &&
          typeof (body.input as Record<string, unknown>).agentId === 'string' &&
          (body.input as Record<string, unknown>).agentId !== capability.agentId
        ) {
          finish(403, { error: 'capability agent mismatch' });
          return;
        }
      }
      // Revalidate capability immediately before dispatch across all routes so
      // a revocation or turn replacement during body streaming cannot execute.
      if (capability && !this.isLiveCapability(bearer, capability)) {
        finish(401, { error: 'capability expired or revoked' });
        return;
      }
      const placeId = capability ? capability.placeId : requestedPlaceId;
      if (typeof placeId === 'string' && this.currentSession &&
          !this.currentSession(placeId, request.headers['x-beeline-place-reset']))
        throw new Error('this daemon is not serving that chat');
      if (request.url === '/session') {
        if (!this.session || typeof placeId !== 'string')
          throw new Error('Session tools unavailable');
        finish(200, await this.session(placeId, body, capability));
      } else if (request.url === '/workspace') {
        if (!this.workspace || typeof placeId !== 'string')
          throw new Error('workspace is unavailable here');
        const suppliedParent = typeof body.parentRoomId === 'string' && body.parentRoomId ? body.parentRoomId : undefined;
        if (capability && suppliedParent && suppliedParent !== capability.parentRoomId) {
          finish(403, { error: 'capability parent room mismatch' });
          return;
        }
        const text = await this.workspace(placeId, capability ? capability.parentRoomId : suppliedParent);
        finish(200, { text: compactPreparationText(text) });
      } else {
        finish(
          200,
          await this.runner.run(
            { roomId: placeId, argv: body.argv, stdin: body.stdin, secrets: body.secrets },
            (output) => frame({ type: 'output', ...output }),
          ),
        );
      }
    } catch (error) {
      if (error instanceof HostMcpAuthError) {
        finish(error.status, { error: error.message });
      } else if (request.url === '/workspace') {
        const message = error instanceof Error ? error.message : String(error);
        finish(200, { text: compactPreparationText(`The checkout could not be made: ${message}`) });
      } else {
        finish(400, { error: error instanceof Error ? error.message : String(error) });
      }
    }
  }
}
