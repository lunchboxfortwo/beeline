import { expect, it, vi } from 'vitest';
const sentry = vi.hoisted(() => ({ setMobileErrorUser: vi.fn() }));
vi.mock('@/buzz/sentry', () => sentry);
vi.mock('@/track/diagnostics', () => ({ authDiagnostic: vi.fn(), diagnosticIdentity: vi.fn() }));
vi.mock('./signin-funnel', () => ({ funnelSignedIn: vi.fn(), beginFunnelAttempt: vi.fn(async () => undefined), funnelCallback: vi.fn() }));
vi.mock('@/buzz/runtime-config', () => ({ getBuzzRuntimeConfig: () => ({ monolithUrl: 'https://fixture.invalid' }) }));
vi.mock('@/auth/monolith-secure-storage', () => ({ monolithSecureStorage: async () => ({}) }));
vi.mock('@/utils/web-storage', () => ({ webRuntimeStorage: () => undefined }));
vi.mock('@/sync/client-reset', () => ({ resetClientState: vi.fn() }));
import { MonolithSession } from './monolith-session';

it('sign-in names the identity on phone error reports and sign-out clears it', async () => {
  const identityId = 'a'.repeat(64);
  const values = new Map<string, string>();
  const storage = {
    getItemAsync: async (key: string) => values.get(key) ?? null,
    setItemAsync: async (key: string, value: string) => { values.set(key, value); },
    deleteItemAsync: async (key: string) => { values.delete(key); },
  };
  const session = new MonolithSession('https://fixture.invalid', async (url) => String(url).endsWith('/v1/auth/logout')
    ? new Response(null, { status: 204 })
    : new Response(JSON.stringify({ accessToken: 'access', refreshToken: 'refresh', identityId, accessExpiresAt: Date.now() + 600_000 })),
  async () => storage);
  await session.exchangeGoogleTicket('ticket');
  await vi.waitFor(() => expect(sentry.setMobileErrorUser).toHaveBeenLastCalledWith(identityId));
  await session.signOut();
  await vi.waitFor(() => expect(sentry.setMobileErrorUser).toHaveBeenLastCalledWith(null));
  expect(new Set(sentry.setMobileErrorUser.mock.calls.map(([id]) => id))).toEqual(new Set([identityId, null]));
});

it('completes local sign-out while the logout request is still pending', async () => {
  const identityId = 'b'.repeat(64);
  const values = new Map<string, string>();
  const storage = {
    getItemAsync: async (key: string) => values.get(key) ?? null,
    setItemAsync: async (key: string, value: string) => { values.set(key, value); },
    deleteItemAsync: async (key: string) => { values.delete(key); },
  };
  let finishRevocation!: (response: Response) => void;
  const logout = new Promise<Response>(resolve => { finishRevocation = resolve; });
  const fetch = vi.fn(async (url: RequestInfo | URL) => String(url).endsWith('/v1/auth/logout')
    ? logout
    : new Response(JSON.stringify({ accessToken: 'access', refreshToken: 'refresh', identityId, accessExpiresAt: Date.now() + 600_000 })));
  const session = new MonolithSession('https://fixture.invalid', fetch, async () => storage);
  await session.exchangeGoogleTicket('ticket');
  const signedOut = vi.fn();
  const completion = session.signOut().then(signedOut);
  try {
    // Drain the local storage and identity work without releasing the network request.
    await vi.waitFor(() => expect(signedOut).toHaveBeenCalledOnce(), { timeout: 500 });
    expect(values.size).toBe(0);
    expect(await session.identityId()).toBeNull();
    expect(fetch).toHaveBeenLastCalledWith('https://fixture.invalid/v1/auth/logout',
      expect.objectContaining({ body: JSON.stringify({ refreshToken: 'refresh' }) }));
  } finally {
    finishRevocation(new Response(null, { status: 204 }));
    await completion;
  }
});

it('shares the saved-token read started before an opening Room asks for authorization', async () => {
  const identityId = 'a'.repeat(64);
  let finishRead!: (value: string) => void;
  const savedAccess = new Promise<string>(resolve => { finishRead = resolve; });
  const read = vi.fn(async (key: string) => key.includes('.access.') ? savedAccess : identityId);
  const fetch = vi.fn<typeof globalThis.fetch>();
  const session = new MonolithSession('https://fixture.invalid', fetch, async () => ({
    getItemAsync: read,
    setItemAsync: async () => {},
    deleteItemAsync: async () => {},
  }));
  const restore = session.restoreSavedAccess();
  await vi.waitFor(() => expect(read).toHaveBeenCalledWith('buzzy.monolith.access.v1'));
  const authorization = session.authorization();
  finishRead(JSON.stringify({ token: 'access', expiresAt: Date.now() + 600_000, identityId }));
  await restore;
  expect(await authorization).toBe('access');
  expect(read.mock.calls.filter(([key]) => key === 'buzzy.monolith.access.v1')).toHaveLength(1);
  expect(fetch).not.toHaveBeenCalled();
});
