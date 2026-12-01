import { generateKeypair, verifyEvent } from '@beeline/nostr';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('expo-linking', () => ({ createURL: (p: string) => `beeline://${p}` }));
vi.mock('@react-native-async-storage/async-storage', () => ({
  default: { getItem: vi.fn(), setItem: vi.fn(), removeItem: vi.fn() },
}));
vi.mock('@/utils/isDesktopShell', () => ({ isDesktopShell: () => false }));

import {
  OIDC_BIND_KIND,
  OIDC_BIND_MARKER,
  OidcBindError,
  buildOidcBindEvent,
  normalizeManagedHandle,
  parseOidcBindCallback,
  startGitHubBind,
  type OidcBindChallenge,
} from './oidc-bind';
import { finishOidcBind, lookupManagedIdentity, recoverOidcBind } from './github-auth-session';

const identity = generateKeypair();
const challenge: OidcBindChallenge = {
  protocol: 1,
  kind: OIDC_BIND_KIND,
  marker: OIDC_BIND_MARKER,
  ticket: 't'.repeat(43),
  challenge: 'c'.repeat(43),
  provider: 'https://accounts.google.com',
  audience: 'mobile-client',
  subject: 'opaque-google-subject',
  community: 'workspace-one',
  issued_at: 1_800_000_000,
  expires_at: 1_800_000_120,
};

function callbackUrl(overrides: Record<string, string> = {}): string {
  const url = new URL('beeline://beeline/oidc-callback');
  const values: Record<string, string> = {
    state: 's'.repeat(43),
    protocol: String(challenge.protocol),
    kind: String(challenge.kind),
    marker: challenge.marker,
    ticket: challenge.ticket,
    challenge: challenge.challenge,
    provider: challenge.provider,
    audience: challenge.audience,
    subject: challenge.subject,
    community: challenge.community,
    issued_at: String(challenge.issued_at),
    expires_at: String(challenge.expires_at),
    ...overrides,
  };
  for (const [key, value] of Object.entries(values)) url.searchParams.set(key, value);
  return url.toString();
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('OIDC device-key bind protocol', () => {
  it('accepts the previous GitHub callback path during the app transition', () => {
    expect(
      startGitHubBind('https://relay.example', {
        redirectUri: 'beeline://buzz/github-callback',
        state: 's'.repeat(43),
      }).redirectUri,
    ).toBe('beeline://buzz/github-callback');
  });

  it('allows the Expo web GitHub callback to reach the server allowlist', () => {
    for (const redirectUri of [
      'https://web.usebeeline.app/beeline/github-callback',
      'http://127.0.0.1:8081/beeline/github-callback',
    ]) {
      expect(
        startGitHubBind('https://server.usebeeline.app', {
          redirectUri,
          state: 's'.repeat(43),
        }).redirectUri,
      ).toBe(redirectUri);
    }

    expect(() =>
      startGitHubBind('https://server.usebeeline.app', {
        redirectUri: 'https://web.usebeeline.app/other',
        state: 's'.repeat(43),
      }),
    ).toThrowError(expect.objectContaining({ code: 'invalid_redirect' }));
  });

  it('strictly parses the callback and refuses missing, duplicate, or foreign state fields', () => {
    expect(parseOidcBindCallback(callbackUrl(), 's'.repeat(43))).toEqual(challenge);
    const duplicate = `${callbackUrl()}&ticket=${challenge.ticket}`;
    expect(() => parseOidcBindCallback(duplicate, 's'.repeat(43))).toThrow('duplicate ticket');
    expect(() =>
      parseOidcBindCallback(callbackUrl({ state: 'x'.repeat(43) }), 's'.repeat(43)),
    ).toThrow('state mismatch');
    const missing = new URL(callbackUrl());
    missing.searchParams.delete('subject');
    expect(() => parseOidcBindCallback(missing.toString(), 's'.repeat(43))).toThrow('missing');
  });

  it('surfaces callback cancellation/proof errors without constructing a challenge', () => {
    const url = new URL('beeline://beeline/oidc-callback');
    url.searchParams.set('state', 's'.repeat(43));
    url.searchParams.set('error', 'invalid_oidc_proof');
    expect(() => parseOidcBindCallback(url.toString(), 's'.repeat(43))).toThrowError(
      expect.objectContaining({ code: 'invalid_oidc_proof' }),
    );
  });

  it('signs protocol, ticket, challenge, provider identity, tenant, and exact time window', () => {
    const event = buildOidcBindEvent(challenge, identity, challenge.issued_at);
    expect(event.kind).toBe(OIDC_BIND_KIND);
    expect(event.content).toBe('');
    expect(event.tags).toEqual([
      ['t', OIDC_BIND_MARKER],
      ['protocol', '1'],
      ['ticket', challenge.ticket],
      ['challenge', challenge.challenge],
      ['provider', challenge.provider],
      ['audience', challenge.audience],
      ['subject', challenge.subject],
      ['community', challenge.community],
      ['issued_at', String(challenge.issued_at)],
      ['expires_at', String(challenge.expires_at)],
    ]);
    expect(verifyEvent(event)).toBe(true);
    expect(JSON.stringify({ ticket: challenge.ticket, event })).not.toContain('secretKey');
  });

  it('classifies offline, expiry, and identity conflict bind failures', async () => {
    const event = buildOidcBindEvent(challenge, identity, challenge.issued_at);
    vi.stubGlobal('fetch', vi.fn().mockRejectedValueOnce(new TypeError('Network request failed')));
    await expect(finishOidcBind('https://relay.example', challenge, event)).rejects.toMatchObject({
      code: 'offline',
      retryable: true,
    });

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(
        new Response(JSON.stringify({ error: 'ticket_expired', message: 'expired' }), {
          status: 410,
          headers: { 'content-type': 'application/json' },
        }),
      ),
    );
    await expect(finishOidcBind('https://relay.example', challenge, event)).rejects.toMatchObject({
      code: 'ticket_expired',
      retryable: false,
    });

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(
        new Response(JSON.stringify({ error: 'identity_conflict', message: 'already linked' }), {
          status: 409,
          headers: { 'content-type': 'application/json' },
        }),
      ),
    );
    await expect(finishOidcBind('https://relay.example', challenge, event)).rejects.toMatchObject({
      code: 'identity_conflict',
    });
  });

  it('uses a separate explicit request to replace a conflicting device key', async () => {
    const event = buildOidcBindEvent(challenge, identity, challenge.issued_at);
    const requestMock = vi.fn().mockResolvedValueOnce(
      new Response(JSON.stringify({ linked: true, replaced: true, pubkey: identity.publicKey }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );

    await expect(
      recoverOidcBind('https://relay.example', challenge, event, requestMock),
    ).resolves.toEqual({
      linked: true,
      replaced: true,
      pubkey: identity.publicKey,
    });
    expect(requestMock).toHaveBeenCalledTimes(1);
    const [url, init] = requestMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://relay.example/auth/oidc/recover');
    expect(JSON.parse(String(init.body))).toMatchObject({
      ticket: challenge.ticket,
      confirm_replace: true,
      event: { pubkey: identity.publicKey },
    });
  });

  it('rejects missing or duplicate signed fields before sending the secret-free request', async () => {
    const requestMock = vi.fn();
    const event = buildOidcBindEvent(challenge, identity, challenge.issued_at);
    const duplicate = { ...event, tags: [...event.tags, ['ticket', challenge.ticket]] };
    await expect(
      finishOidcBind('https://relay.example', challenge, duplicate, requestMock),
    ).rejects.toMatchObject({
      code: 'invalid_bind_event',
    });
    expect(requestMock).not.toHaveBeenCalled();
  });

  it('uses fresh NIP-98 auth for managed identity lookup and validates managed handles', async () => {
    const requestMock = vi.fn().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          identity: {
            handle: 'ada-lovelace',
            display_name: 'Ada Lovelace',
            source: 'github',
            github_login: 'ada-lovelace',
            github_rename_available: false,
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
    await expect(
      lookupManagedIdentity('https://relay.example', identity, requestMock),
    ).resolves.toEqual({
      handle: 'ada-lovelace',
      displayName: 'Ada Lovelace',
      source: 'github',
      githubLogin: 'ada-lovelace',
      githubRenameAvailable: false,
    });
    const init = requestMock.mock.calls[0]?.[1] as RequestInit;
    expect((init.headers as Record<string, string>).authorization).toMatch(/^Nostr /);
    expect(normalizeManagedHandle('  Ada-123  ')).toBe('ada-123');
    expect(normalizeManagedHandle('admin')).toBeNull();
  });

  it('exposes typed protocol errors', () => {
    expect(new OidcBindError('offline', 'down')).toMatchObject({
      code: 'offline',
      retryable: true,
    });
  });
});
