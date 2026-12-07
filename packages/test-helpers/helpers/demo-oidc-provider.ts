import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { exportJWK, generateKeyPair, SignJWT, type JWK, type KeyLike } from 'jose';

/**
 * A local stand-in for Google's OpenID provider: `/authorize` approves at once
 * and redirects with a code, `/token` checks PKCE and signs an RS256 ID token,
 * and `/jwks` serves the key. Free of vitest so scripts can run it too.
 */
interface AuthorizationRecord {
  codeChallenge: string;
  nonce: string;
  redirectUri: string;
}

export interface ProviderClaims {
  issuer?: string;
  audience?: string | string[];
  authorizedParty?: string;
  subject?: string;
}

export class DemoOidcProvider {
  readonly clientId = 'beeline-test-client';
  readonly clientSecret = 'test-secret';
  readonly kid = 'demo-rsa-1';
  baseUrl = '';
  tokenRequests = 0;
  claims: ProviderClaims = {};
  private server: Server | null = null;
  private privateKey!: KeyLike;
  private publicJwk!: JWK;
  private readonly codes = new Map<string, AuthorizationRecord>();
  private nextCode = 0;

  get issuer(): string {
    return `${this.baseUrl}/issuer`;
  }

  async nativeIdToken(nonce: string): Promise<string> {
    return new SignJWT({ nonce, azp: this.claims.authorizedParty ?? 'android-client' })
      .setProtectedHeader({ alg: 'RS256', kid: this.kid })
      .setIssuer(this.claims.issuer ?? 'https://accounts.google.com')
      .setAudience(this.claims.audience ?? this.clientId)
      .setSubject(this.claims.subject ?? 'google-subject-123')
      .setIssuedAt().setExpirationTime('5m').sign(this.privateKey);
  }

  async start(): Promise<void> {
    const pair = await generateKeyPair('RS256');
    this.privateKey = pair.privateKey;
    this.publicJwk = {
      ...(await exportJWK(pair.publicKey)),
      kid: this.kid,
      alg: 'RS256',
      use: 'sig',
    };
    this.server = createServer((request, response) => {
      void this.handle(request, response).catch(() => {
        response.writeHead(500, { 'content-type': 'application/json' });
        response.end('{"error":"emulator_failure"}');
      });
    });
    await new Promise<void>((resolve) => this.server!.listen(0, '127.0.0.1', resolve));
    const address = this.server.address() as AddressInfo;
    this.baseUrl = `http://127.0.0.1:${address.port}`;
  }

  async close(): Promise<void> {
    if (!this.server) return;
    await new Promise<void>((resolve, reject) =>
      this.server!.close((error) => (error ? reject(error) : resolve())),
    );
    this.server = null;
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? '/', this.baseUrl);
    if (request.method === 'GET' && url.pathname === '/authorize') {
      const expected: Record<string, string> = {
        response_type: 'code',
        client_id: this.clientId,
        scope: 'openid email profile',
        prompt: 'select_account',
        code_challenge_method: 'S256',
      };
      for (const [name, value] of Object.entries(expected)) {
        const actual = url.searchParams.get(name);
        if (actual !== value) throw new Error(`authorize ${name} was ${JSON.stringify(actual)}, expected ${JSON.stringify(value)}`);
      }
      const state = url.searchParams.get('state');
      const nonce = url.searchParams.get('nonce');
      const codeChallenge = url.searchParams.get('code_challenge');
      const redirectUri = url.searchParams.get('redirect_uri');
      if (!state || !nonce || !codeChallenge || !redirectUri)
        throw new Error('missing authorize input');
      const code = `demo-code-${++this.nextCode}`;
      this.codes.set(code, { codeChallenge, nonce, redirectUri });
      const callback = new URL(redirectUri);
      callback.searchParams.set('code', code);
      callback.searchParams.set('state', state);
      response.writeHead(302, { location: callback.toString() });
      response.end();
      return;
    }

    if (request.method === 'GET' && url.pathname === '/jwks') {
      response.writeHead(200, {
        'content-type': 'application/json',
        'cache-control': 'public, max-age=60',
      });
      response.end(JSON.stringify({ keys: [this.publicJwk] }));
      return;
    }

    if (request.method === 'POST' && url.pathname === '/token') {
      this.tokenRequests += 1;
      const chunks: Buffer[] = [];
      for await (const chunk of request)
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      const body = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
      const code = body.get('code') ?? '';
      const record = this.codes.get(code);
      if (!record) return this.json(response, 400, { error: 'invalid_grant' });
      this.codes.delete(code);
      const verifier = body.get('code_verifier') ?? '';
      const actualChallenge = createHash('sha256').update(verifier).digest('base64url');
      if (
        body.get('grant_type') !== 'authorization_code' ||
        body.get('client_id') !== this.clientId ||
        body.get('client_secret') !== this.clientSecret ||
        body.get('redirect_uri') !== record.redirectUri ||
        actualChallenge !== record.codeChallenge
      ) {
        return this.json(response, 400, { error: 'invalid_request' });
      }
      const now = Math.floor(Date.now() / 1_000);
      const issuer = this.claims.issuer ?? this.issuer;
      const audience = this.claims.audience ?? this.clientId;
      const subject = this.claims.subject ?? 'google-subject-123';
      const token = new SignJWT({
        nonce: record.nonce,
        ...(this.claims.authorizedParty === undefined ? {} : { azp: this.claims.authorizedParty }),
      })
        .setProtectedHeader({ alg: 'RS256', kid: this.kid, typ: 'JWT' })
        .setIssuer(issuer)
        .setAudience(audience)
        .setSubject(subject)
        .setIssuedAt(now)
        .setExpirationTime(now + 600);
      return this.json(response, 200, {
        token_type: 'Bearer',
        id_token: await token.sign(this.privateKey),
      });
    }

    this.json(response, 404, { error: 'not_found' });
  }

  private json(response: ServerResponse, status: number, body: unknown): void {
    response.writeHead(status, { 'content-type': 'application/json' });
    response.end(JSON.stringify(body));
  }
}

