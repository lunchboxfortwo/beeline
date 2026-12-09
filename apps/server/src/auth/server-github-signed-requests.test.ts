import { generateKeypair, nip98AuthHeader, type Keypair } from '@beeline/nostr';
import { expect, it } from 'vitest';
import {
  alphaTenant,
  app,
  bindGitHubIdentity,
  useAuthServerFixture,
} from '../../../../packages/test-helpers/helpers/server.js';

useAuthServerFixture();

const installPath = '/auth/github/install/start';
const installRedirect = 'beeline://beeline/github-installation';

function sign(identity: Keypair, url: string, method: string): string {
  return nip98AuthHeader(
    identity.secretKey,
    identity.publicKey,
    `${alphaTenant.origin}${url}`,
    method,
  );
}

it.each([
  {
    name: 'installation start',
    method: 'POST',
    path: () => installPath,
    payload: (pubkey: string) => ({ pubkey, redirect_uri: installRedirect }),
    status: 200,
    body: {
      authorization_url: expect.stringMatching(
        /^https:\/\/github\.test\/apps\/beeline\/installations\/new\?state=.+$/,
      ),
    },
  },
  {
    name: 'repository listing',
    method: 'GET',
    path: (pubkey: string) => `/auth/github/repos/${pubkey}`,
    status: 200,
    body: { installed: false, installations: [], repositories: [] },
  },
  {
    name: 'repository creation',
    method: 'POST',
    path: (pubkey: string) => `/auth/github/repos/${pubkey}`,
    payload: () => ({ installation_id: 77, name: 'widget' }),
    status: 404,
    body: { error: 'installation_unavailable', message: 'GitHub installation is unavailable' },
  },
  {
    name: 'repository access',
    method: 'GET',
    path: (pubkey: string) => `/auth/github/repo-access/${pubkey}?full_name=acme%2Fwidget`,
    status: 200,
    body: {
      accessible: false,
      reason: 'not_granted',
      grant_needed: true,
      install_url: 'https://github.test/apps/beeline/installations/new',
    },
  },
] as const)('verifies and consumes the signed request for $name', async (route) => {
  const identity = generateKeypair();
  const other = generateKeypair();
  await bindGitHubIdentity(identity, 'd'.repeat(43));
  const url = route.path(identity.publicKey);
  const request = (authorization: string) =>
    app.inject({
      method: route.method,
      url,
      ...('payload' in route ? { payload: route.payload(identity.publicKey) } : {}),
      headers: { host: alphaTenant.host, authorization },
    });

  const wrongMethod = await request(sign(identity, url, route.method === 'GET' ? 'POST' : 'GET'));
  expect(wrongMethod.statusCode).toBe(401);
  expect(wrongMethod.json()).toEqual({
    error: 'unauthorized',
    message: 'NIP-98 request binding mismatch',
  });

  const wrongSigner = await request(sign(other, url, route.method));
  expect(wrongSigner.statusCode).toBe(401);
  expect(wrongSigner.json()).toEqual({ error: 'unauthorized', message: 'NIP-98 signer mismatch' });

  const authorization = sign(identity, url, route.method);
  const first = await request(authorization);
  expect(first.statusCode).toBe(route.status);
  expect(first.json()).toEqual(route.body);

  const replay = await request(authorization);
  expect(replay.statusCode).toBe(401);
  expect(replay.json()).toEqual({
    error: 'replayed_auth',
    message: 'NIP-98 authentication was already used',
  });
});

it('verifies HEAD repository listing with the GET signing method', async () => {
  const identity = generateKeypair();
  const url = `/auth/github/repos/${identity.publicKey}`;
  const request = (method: 'GET' | 'HEAD') =>
    app.inject({
      method: 'HEAD',
      url,
      headers: { host: alphaTenant.host, authorization: sign(identity, url, method) },
    });

  expect((await request('HEAD')).statusCode).toBe(401);
  const response = await request('GET');
  expect(response.statusCode).toBe(200);
  expect(response.body).toBe('');
});

it('validates the installation start body, pubkey and redirect before authentication', async () => {
  const { publicKey } = generateKeypair();
  const request = (payload?: { pubkey: string; redirect_uri: string }) =>
    app.inject({
      method: 'POST',
      url: installPath,
      headers: { host: alphaTenant.host },
      payload,
    });

  const noBody = await request();
  expect(noBody.statusCode).toBe(400);
  expect(noBody.json()).toEqual({
    error: 'invalid_request',
    message: 'expected GitHub installation request',
  });

  const invalidPubkey = await request({ pubkey: 'invalid', redirect_uri: 'invalid' });
  expect(invalidPubkey.statusCode).toBe(400);
  expect(invalidPubkey.json()).toEqual({ error: 'invalid_pubkey', message: 'invalid public key' });

  const invalidRedirect = await request({ pubkey: publicKey, redirect_uri: 'invalid' });
  expect(invalidRedirect.statusCode).toBe(400);
  expect(invalidRedirect.json()).toEqual({
    error: 'invalid_redirect',
    message: 'invalid installation redirect',
  });

  const unsigned = await request({ pubkey: publicKey, redirect_uri: installRedirect });
  expect(unsigned.statusCode).toBe(401);
  expect(unsigned.json()).toEqual({
    error: 'unauthorized',
    message: 'NIP-98 authentication required',
  });
});
