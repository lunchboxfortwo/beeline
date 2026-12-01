import { signEvent, verifyEvent, type NostrEvent } from '@beeline/nostr';
import type { Identity } from './buzz-identity-storage';

const OIDC_BIND_PROTOCOL = 1 as const;
export const OIDC_BIND_KIND = 24_250 as const;
export const OIDC_BIND_MARKER = 'beeline-oidc-bind-v1' as const;

// Exact native identities from apps/mobile/app.config.js. Keep this closed set in sync.
export const MOBILE_APP_SCHEMES = ['beeline'] as const;

const MOBILE_APP_PROTOCOLS = new Set<string>(MOBILE_APP_SCHEMES.map((scheme) => `${scheme}:`));
const GITHUB_SIGN_IN_DEEP_LINKS = MOBILE_APP_SCHEMES.flatMap((scheme) => [
  `${scheme}://beeline/github-callback`,
  // Accept callbacks from browser sessions opened by an older app build.
  `${scheme}://buzz/github-callback`,
]);

export const OIDC_TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const HEX_KEY_RE = /^[0-9a-f]{64}$/;
const MANAGED_HANDLE_RE = /^[a-z0-9][a-z0-9-]{2,29}$/;
const GITHUB_HANDLE_RE = /^[a-z0-9][a-z0-9-]{0,38}$/;
const MANAGED_HANDLE_BLOCKLIST = new Set(['admin', 'support', 'beeline']);
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '10.0.2.2']);

export class OidcBindError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'OidcBindError';
  }

  get retryable(): boolean {
    return this.code === 'offline' || (this.status !== undefined && this.status >= 500);
  }
}

export interface ManagedIdentity {
  handle: string;
  displayName: string;
  source: 'key' | 'github';
  githubLogin?: string;
  githubRenameAvailable: boolean;
}

export interface OidcBindChallenge {
  protocol: typeof OIDC_BIND_PROTOCOL;
  kind: typeof OIDC_BIND_KIND;
  marker: typeof OIDC_BIND_MARKER;
  ticket: string;
  challenge: string;
  provider: string;
  audience: string;
  subject: string;
  community: string;
  issued_at: number;
  expires_at: number;
}

export interface OidcBindStart {
  authorizationUrl: string;
  redirectUri: string;
  state: string;
}

export interface OidcBindResult {
  linked: true;
  idempotent: boolean;
  pubkey: string;
  identity?: ManagedIdentity;
}

export interface OidcRecoveryResult {
  linked: true;
  replaced: boolean;
  pubkey: string;
  identity?: ManagedIdentity;
}

export function normalizeManagedHandle(value: string): string | null {
  const handle = value.trim().toLowerCase();
  return MANAGED_HANDLE_RE.test(handle) && !MANAGED_HANDLE_BLOCKLIST.has(handle) ? handle : null;
}

export function parseManagedIdentity(value: unknown): ManagedIdentity | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (
    typeof record.handle !== 'string' ||
    typeof record.display_name !== 'string' ||
    (record.source !== 'key' && record.source !== 'github') ||
    typeof record.github_rename_available !== 'boolean' ||
    (record.github_login !== undefined && typeof record.github_login !== 'string')
  ) {
    return null;
  }
  const validHandle =
    record.source === 'key'
      ? normalizeManagedHandle(record.handle) === record.handle
      : GITHUB_HANDLE_RE.test(record.handle);
  if (
    !validHandle ||
    !record.display_name.trim() ||
    record.display_name.length > 60 ||
    (typeof record.github_login === 'string' && !GITHUB_HANDLE_RE.test(record.github_login))
  ) {
    return null;
  }
  return {
    handle: record.handle,
    displayName: record.display_name,
    source: record.source,
    ...(typeof record.github_login === 'string' ? { githubLogin: record.github_login } : {}),
    githubRenameAvailable: record.github_rename_available,
  };
}

export function authEndpoint(baseUrl: string, path: string): URL {
  const base = new URL(baseUrl);
  if (base.protocol !== 'https:' && base.protocol !== 'http:') {
    throw new OidcBindError('invalid_configuration', 'auth base URL must use HTTP or HTTPS');
  }
  if (base.username || base.password || base.search || base.hash) {
    throw new OidcBindError('invalid_configuration', 'auth base URL must be an origin');
  }
  return new URL(path, `${base.origin}/`);
}

function exactParam(params: URLSearchParams, name: string): string {
  const values = params.getAll(name);
  if (values.length !== 1 || !values[0]) {
    throw new OidcBindError('invalid_callback', `OIDC callback has missing or duplicate ${name}`);
  }
  return values[0];
}

function integerParam(params: URLSearchParams, name: string): number {
  const raw = exactParam(params, name);
  if (!/^\d{1,12}$/.test(raw)) {
    throw new OidcBindError('invalid_callback', `OIDC callback has invalid ${name}`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) {
    throw new OidcBindError('invalid_callback', `OIDC callback has invalid ${name}`);
  }
  return value;
}

function normalizedIssuer(value: string): string {
  const issuer = new URL(value);
  if (
    issuer.protocol !== 'https:' &&
    !(issuer.protocol === 'http:' && LOOPBACK_HOSTS.has(issuer.hostname))
  ) {
    throw new OidcBindError('invalid_callback', 'OIDC provider must use HTTPS');
  }
  if (issuer.username || issuer.password || issuer.search || issuer.hash) {
    throw new OidcBindError('invalid_callback', 'OIDC provider URL is malformed');
  }
  const port =
    (issuer.protocol === 'https:' && issuer.port === '443') ||
    (issuer.protocol === 'http:' && issuer.port === '80') ||
    !issuer.port
      ? ''
      : `:${issuer.port}`;
  return `${issuer.protocol}//${issuer.hostname.toLowerCase()}${port}${issuer.pathname}`.replace(
    /\/$/,
    '',
  );
}

function exactRedirect(raw: string, expected: string): boolean {
  return raw === expected || (!expected.endsWith('/') && raw === `${expected}/`);
}

function rawUrlHasCredentials(raw: string): boolean {
  return /^([a-z][a-z\d+.-]*):\/\/([^/?#]*)/i.exec(raw)?.[2]?.includes('@') ?? false;
}

export function assertOidcBindChallenge(value: OidcBindChallenge): void {
  if (value.protocol !== OIDC_BIND_PROTOCOL || value.kind !== OIDC_BIND_KIND) {
    throw new OidcBindError('unsupported_protocol', 'OIDC bind protocol is not supported');
  }
  if (value.marker !== OIDC_BIND_MARKER) {
    throw new OidcBindError('invalid_callback', 'OIDC bind marker is invalid');
  }
  if (!OIDC_TOKEN_RE.test(value.ticket) || !OIDC_TOKEN_RE.test(value.challenge)) {
    throw new OidcBindError('invalid_callback', 'OIDC bind ticket or challenge is invalid');
  }
  if (
    !value.audience ||
    !value.subject ||
    !value.community ||
    value.audience.length > 512 ||
    value.subject.length > 512 ||
    value.community.length > 512
  ) {
    throw new OidcBindError('invalid_callback', 'OIDC bind identity fields are invalid');
  }
  if (normalizedIssuer(value.provider) !== value.provider) {
    throw new OidcBindError('invalid_callback', 'OIDC provider is not normalized');
  }
  if (
    !Number.isSafeInteger(value.issued_at) ||
    !Number.isSafeInteger(value.expires_at) ||
    value.expires_at <= value.issued_at ||
    value.expires_at - value.issued_at > 5 * 60
  ) {
    throw new OidcBindError('invalid_callback', 'OIDC bind time window is invalid');
  }
}

export function startGitHubBind(
  baseUrl: string,
  input: { redirectUri: string; state: string },
): OidcBindStart {
  if (!OIDC_TOKEN_RE.test(input.state)) {
    throw new OidcBindError('invalid_state', 'OIDC app state must be 32 random bytes');
  }
  const base = authEndpoint(baseUrl, '/');
  const redirect = new URL(input.redirectUri);
  const associatedRedirect = `${base.origin}/auth/github/mobile-callback`;
  const isAssociatedLink =
    redirect.protocol === 'https:' &&
    exactRedirect(input.redirectUri, associatedRedirect) &&
    !redirect.search &&
    !redirect.hash;
  const isLoopback = LOOPBACK_HOSTS.has(base.hostname);
  const isEmulatorScheme = isLoopback && MOBILE_APP_PROTOCOLS.has(redirect.protocol);
  const isGitHubAppScheme = GITHUB_SIGN_IN_DEEP_LINKS.some((deepLink) =>
    exactRedirect(input.redirectUri, deepLink),
  );
  const isGitHubWebCallback =
    (redirect.protocol === 'https:' ||
      (redirect.protocol === 'http:' && LOOPBACK_HOSTS.has(redirect.hostname))) &&
    exactRedirect(input.redirectUri, `${redirect.origin}/beeline/github-callback`);
  if (
    (!isAssociatedLink && !isEmulatorScheme && !isGitHubAppScheme && !isGitHubWebCallback) ||
    redirect.username ||
    redirect.password ||
    rawUrlHasCredentials(input.redirectUri) ||
    ((isEmulatorScheme || isGitHubAppScheme || isGitHubWebCallback) &&
      (redirect.search || redirect.hash))
  ) {
    throw new OidcBindError(
      'invalid_redirect',
      'OIDC completion must use an allowed associated link or app deep link',
    );
  }
  const url = authEndpoint(baseUrl, '/auth/github/start');
  url.searchParams.set('app_redirect', input.redirectUri);
  url.searchParams.set('app_state', input.state);
  return { authorizationUrl: url.toString(), redirectUri: input.redirectUri, state: input.state };
}

export function parseOidcBindCallback(
  callbackUrl: string,
  expectedState: string,
): OidcBindChallenge {
  const url = new URL(callbackUrl);
  const state = exactParam(url.searchParams, 'state');
  if (state !== expectedState) {
    throw new OidcBindError('state_mismatch', 'OIDC callback state mismatch');
  }
  const errors = url.searchParams.getAll('error');
  if (errors.length > 1) {
    throw new OidcBindError('invalid_callback', 'OIDC callback has duplicate error');
  }
  if (errors[0]) {
    const message = url.searchParams.getAll('message');
    if (message.length > 1) {
      throw new OidcBindError('invalid_callback', 'OIDC callback has duplicate message');
    }
    throw new OidcBindError(errors[0], message[0] || 'Account authorization did not complete');
  }
  const allowed = new Set([
    'state',
    'protocol',
    'kind',
    'marker',
    'ticket',
    'challenge',
    'provider',
    'audience',
    'subject',
    'community',
    'issued_at',
    'expires_at',
  ]);
  for (const key of url.searchParams.keys()) {
    if (!allowed.has(key)) {
      throw new OidcBindError('invalid_callback', `unexpected OIDC callback field: ${key}`);
    }
  }
  const challenge: OidcBindChallenge = {
    protocol: integerParam(url.searchParams, 'protocol') as 1,
    kind: integerParam(url.searchParams, 'kind') as 24_250,
    marker: exactParam(url.searchParams, 'marker') as typeof OIDC_BIND_MARKER,
    ticket: exactParam(url.searchParams, 'ticket'),
    challenge: exactParam(url.searchParams, 'challenge'),
    provider: exactParam(url.searchParams, 'provider'),
    audience: exactParam(url.searchParams, 'audience'),
    subject: exactParam(url.searchParams, 'subject'),
    community: exactParam(url.searchParams, 'community'),
    issued_at: integerParam(url.searchParams, 'issued_at'),
    expires_at: integerParam(url.searchParams, 'expires_at'),
  };
  assertOidcBindChallenge(challenge);
  return challenge;
}

export function buildOidcBindEvent(
  challenge: OidcBindChallenge,
  identity: Pick<Identity, 'secretKey' | 'publicKey'>,
  createdAt = Math.floor(Date.now() / 1_000),
): NostrEvent {
  assertOidcBindChallenge(challenge);
  if (!HEX_KEY_RE.test(identity.publicKey) || !Number.isSafeInteger(createdAt)) {
    throw new OidcBindError('invalid_identity', 'OIDC bind signer is invalid');
  }
  return signEvent(
    {
      pubkey: identity.publicKey,
      created_at: createdAt,
      kind: OIDC_BIND_KIND,
      tags: [
        ['t', OIDC_BIND_MARKER],
        ['protocol', String(challenge.protocol)],
        ['ticket', challenge.ticket],
        ['challenge', challenge.challenge],
        ['provider', challenge.provider],
        ['audience', challenge.audience],
        ['subject', challenge.subject],
        ['community', challenge.community],
        ['issued_at', String(challenge.issued_at)],
        ['expires_at', String(challenge.expires_at)],
      ],
      content: '',
    },
    identity.secretKey,
  );
}

export function assertOidcBindEvent(challenge: OidcBindChallenge, event: NostrEvent): void {
  const expected: ReadonlyArray<readonly [string, string]> = [
    ['t', OIDC_BIND_MARKER],
    ['protocol', String(challenge.protocol)],
    ['ticket', challenge.ticket],
    ['challenge', challenge.challenge],
    ['provider', challenge.provider],
    ['audience', challenge.audience],
    ['subject', challenge.subject],
    ['community', challenge.community],
    ['issued_at', String(challenge.issued_at)],
    ['expires_at', String(challenge.expires_at)],
  ];
  if (
    event.kind !== OIDC_BIND_KIND ||
    event.content !== '' ||
    event.tags.length !== expected.length
  ) {
    throw new OidcBindError('invalid_bind_event', 'bind event shape is invalid');
  }
  for (const [name, value] of expected) {
    const matches = event.tags.filter((tag) => tag[0] === name);
    if (matches.length !== 1 || matches[0]!.length !== 2 || matches[0]![1] !== value) {
      throw new OidcBindError(
        'invalid_bind_event',
        `bind event has missing, duplicate, or mismatched ${name}`,
      );
    }
  }
  if (
    event.created_at < challenge.issued_at - 60 ||
    event.created_at > challenge.expires_at ||
    !verifyEvent(event)
  ) {
    throw new OidcBindError('invalid_bind_event', 'bind event signature or timestamp is invalid');
  }
}

export function isValidHexPubkey(value: unknown): value is string {
  return typeof value === 'string' && HEX_KEY_RE.test(value);
}
