import type { FunnelAuthObservation, SigninAttemptObservation } from '@beeline/api-contract/signin-funnel';
import { createHmac } from 'node:crypto';
import { PGlite, type PGliteInterface, type Transaction } from '@electric-sql/pglite';
import { generateKeypair, nip98AuthHeader, signEvent, type Keypair } from '@beeline/nostr';
import { afterEach, beforeEach, expect } from 'vitest';
import { DemoOidcProvider } from './demo-oidc-provider.js';

export { DemoOidcProvider };
import { OidcClient } from '../../../apps/server/src/auth/oidc.js';
import { GitHubAppClient, GitHubOAuthClient, type GitHubOrganizationMembership } from '../../../apps/server/src/auth/github.js';
import { OIDC_BIND_KIND, OIDC_BIND_MARKER } from '../../../apps/server/src/auth/protocol.js';
import { buildAuthServer, type AuthTenant } from '../../../apps/server/src/auth/server.js';
import {
  AuthStore,
  type SqlExecutor,
  type SqlResult,
  type TransactionalDatabase,
} from '../../../apps/server/src/auth/store.js';
import type { QueryResultRow } from 'pg';
import type { FastifyInstance } from 'fastify';

export class PgliteDatabase implements TransactionalDatabase {
  constructor(readonly client: PGliteInterface) {}

  async query<Row extends QueryResultRow>(
    sql: string,
    values: unknown[] = [],
  ): Promise<SqlResult<Row>> {
    const result = await this.client.query<Row>(sql, values);
    return { rows: result.rows, rowCount: result.rows.length || result.affectedRows || 0 };
  }

  async transaction<T>(work: (transaction: SqlExecutor) => Promise<T>): Promise<T> {
    return this.client.transaction(async (transaction) => work(this.executor(transaction)));
  }

  async close(): Promise<void> {
    await this.client.close();
  }

  private executor(transaction: Transaction): SqlExecutor {
    return {
      query: async <Row extends QueryResultRow>(sql: string, values: unknown[] = []) => {
        const result = await transaction.query<Row>(sql, values);
        return { rows: result.rows, rowCount: result.rows.length || result.affectedRows || 0 };
      },
    };
  }
}

export interface BindChallenge {
  protocol: number;
  kind: number;
  marker: string;
  ticket: string;
  challenge: string;
  provider: string;
  audience: string;
  subject: string;
  community: string;
  issued_at: number;
  expires_at: number;
}

export const alphaTenant: AuthTenant = {
  host: 'alpha.example',
  community: 'community-alpha',
  roomCommunityIds: ['11111111-1111-4111-8111-111111111111'],
  origin: 'https://alpha.example',
};
export const betaTenant: AuthTenant = {
  host: 'beta.example',
  community: 'community-beta',
  roomCommunityIds: ['22222222-2222-4222-8222-222222222222'],
  origin: 'https://beta.example',
};

export function startCookie(header: string | string[] | undefined): string {
  const value = Array.isArray(header) ? header[0] : header;
  if (!value) throw new Error('OIDC start response did not set its browser-session cookie');
  return value.split(';', 1)[0]!;
}

export function bindEvent(challenge: BindChallenge, identity: Keypair) {
  return signEvent(
    {
      pubkey: identity.publicKey,
      created_at: Math.floor(Date.now() / 1_000),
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

export let provider: DemoOidcProvider;
export let database: PgliteDatabase;
export let store: AuthStore;
export let app: FastifyInstance;
export let githubState = '';

export const state: {
  githubSubject: string;
  githubLogin: string;
  githubDisplayName: string;
  githubUserInstallations: number[] | Error;
  githubAppInstallations: number[] | Error;
  /** Org login → what the user's own token says about their membership. */
  githubOrganizationMemberships: Record<string, GitHubOrganizationMembership>;
  githubOrganizationAdmins: string[];
  githubAppInstallationDetail:
    | Array<{
        installationId: number;
        accountId: string;
        login: string;
        type: 'User' | 'Organization';
      }>
    | undefined;
  githubAppRepositoryDetail:
    Record<number, Array<{ id: number; name: string; fullName: string }>> | undefined;
  githubInstallationListCalls: number;
  githubRepositoryListError: Error | undefined;
  githubInstallationAccess: boolean | Error;
  githubRepositoryLookup: { id: number; fullName: string } | undefined;
  installationLookupToken?: string;
  agentPairingClaim: NonNullable<Parameters<typeof buildAuthServer>[0]['claimAgentPairingCode']>;
  agentConnectRename: NonNullable<Parameters<typeof buildAuthServer>[0]['renameConnectedAgent']>;
  agentConnectFinish: NonNullable<
    Parameters<typeof buildAuthServer>[0]['finishAgentConnectPairing']
  >;
  logLines: string[];
} = {
  githubSubject: '123',
  githubLogin: 'octocat',
  githubDisplayName: 'The Octocat',
  githubUserInstallations: [],
  githubAppInstallations: [],
  githubOrganizationMemberships: {},
  githubOrganizationAdmins: [],
  githubAppInstallationDetail: undefined,
  githubAppRepositoryDetail: undefined,
  githubInstallationListCalls: 0,
  githubRepositoryListError: undefined,
  githubInstallationAccess: true,
  githubRepositoryLookup: undefined,
  agentPairingClaim: async () => ({ status: 'not_found' }),
  agentConnectRename: async () => ({ status: 'not_found' }),
  agentConnectFinish: async () => ({ status: 'not_found' }),
  logLines: [],
};

export function useAuthServerFixture(options: {onFunnelAuth?: (input:FunnelAuthObservation)=>Promise<void>; onSigninAttempt?: (input:SigninAttemptObservation)=>Promise<void>; nativeGoogle?: boolean; subscribeCompletion?: (hash:string,wake:()=>void)=>()=>void} = {}): void {
  beforeEach(async () => {
    provider = new DemoOidcProvider();
    await provider.start();
    const pglite = new PGlite();
    await pglite.waitReady;
    database = new PgliteDatabase(pglite);
    store = new AuthStore(database);
    await store.migrate();
    state.githubSubject = '123';
    state.githubLogin = 'octocat';
    state.githubDisplayName = 'The Octocat';
    state.githubUserInstallations = [];
    state.githubAppInstallations = [];
    state.githubOrganizationMemberships = {};
    state.githubOrganizationAdmins = [];
    state.githubAppInstallationDetail = undefined;
    state.githubAppRepositoryDetail = undefined;
    state.githubInstallationListCalls = 0;
    state.githubRepositoryListError = undefined;
    state.githubInstallationAccess = true;
    state.githubRepositoryLookup = undefined;
    state.installationLookupToken = undefined;
    state.agentPairingClaim = async () => ({ status: 'not_found' });
    state.agentConnectRename = async () => ({ status: 'not_found' });
    state.agentConnectFinish = async () => ({ status: 'not_found' });
    state.logLines = [];
    app = buildAuthServer({
      onFunnelAuth: options.onFunnelAuth,
      onSigninAttempt: options.onSigninAttempt,
      store,
      subscribeCompletion: options.subscribeCompletion,
      oidc: new OidcClient({
        issuer: options.nativeGoogle ? 'https://accounts.google.com' : provider.issuer,
        ...(options.nativeGoogle ? { androidClientIds: ['android-client'] } : {}),
        authorizationEndpoint: `${provider.baseUrl}/authorize`,
        tokenEndpoint: `${provider.baseUrl}/token`,
        jwksUri: `${provider.baseUrl}/jwks`,
        clientId: provider.clientId,
        clientSecret: provider.clientSecret,
        allowInsecure: true,
      }),
      github: {
        oauth: {
          config: { clientId: 'github-client', clientSecret: 'github-secret' },
          authorizationUrl: ({ state, redirectUri }: { state: string; redirectUri: string }) => {
            githubState = state;
            return `https://github.test/authorize?state=${state}&redirect_uri=${encodeURIComponent(redirectUri)}`;
          },
          exchangeCode: async () => ({
            issuer: 'https://github.com' as const,
            audience: 'github-client',
            subject: state.githubSubject,
            login: state.githubLogin,
            displayName: state.githubDisplayName,
            accessToken: 'github-user-token',
          }),
        } as unknown as GitHubOAuthClient,
        app: {
          publicInstallUrl: 'https://github.test/apps/beeline/installations/new',
          installationUrl: (state: string) =>
            `https://github.test/apps/beeline/installations/new?state=${state}`,
          installationAccount: async (installationId: number) => ({
            id: installationId === 77 ? '123' : '456',
            login: installationId === 77 ? 'octocat' : 'acme',
            type: installationId === 77 ? ('User' as const) : ('Organization' as const),
            repositorySelection: 'all' as const,
          }),
          listUserInstallationIds: async () => {
            if (state.githubUserInstallations instanceof Error) throw state.githubUserInstallations;
            return state.githubUserInstallations;
          },
          organizationAdmin: async (_token: string, organization: string) => state.githubOrganizationAdmins.includes(organization),
          // The membership fallback: what the user's own token says about the
          // organization that owns an installation the listing left out.
          organizationMembership: async (_token: string, organization: string) =>
            state.githubOrganizationMemberships[organization] ?? 'none',
          // The App JWT enumeration the server-side reconcile relies on.
          listInstallations: async () => {
            state.githubInstallationListCalls += 1;
            if (state.githubAppInstallations instanceof Error) throw state.githubAppInstallations;
            if (state.githubAppInstallationDetail) {
              return state.githubAppInstallationDetail.map(
                ({ installationId, accountId, login, type }) => ({
                  installationId,
                  account: {
                    id: accountId,
                    login,
                    type,
                    repositorySelection: 'all' as const,
                  },
                }),
              );
            }
            return state.githubAppInstallations.map((installationId) => ({
              installationId,
              account: {
                id: installationId === 77 ? '123' : '456',
                login: installationId === 77 ? 'octocat' : 'acme',
                type: installationId === 77 ? ('User' as const) : ('Organization' as const),
                repositorySelection: 'all' as const,
              },
            }));
          },
          userCanAccessInstallation: async (token: string) => {
            state.installationLookupToken = token;
            if (state.githubInstallationAccess instanceof Error)
              throw state.githubInstallationAccess;
            return state.githubInstallationAccess;
          },
          repositoryByFullName: async () => state.githubRepositoryLookup,
          listRepositories: async (installationId: number) => {
            if (state.githubRepositoryListError) throw state.githubRepositoryListError;
            if (state.githubAppRepositoryDetail) {
              return (state.githubAppRepositoryDetail[installationId] ?? []).map((repo) => ({
                ...repo,
                installationId,
                remote: `https://github.com/${repo.fullName}.git`,
                defaultBranch: 'main',
              }));
            }
            return [
              {
                id: 42,
                installationId,
                name: 'widget',
                fullName: installationId === 77 ? 'octocat/widget' : 'acme/widget',
                remote:
                  installationId === 77
                    ? 'https://github.com/octocat/widget.git'
                    : 'https://github.com/acme/widget.git',
                defaultBranch: 'main',
              },
            ];
          },

        } as unknown as GitHubAppClient,
      },
      tenants: [alphaTenant, betaTenant],
      claimAgentPairingCode: (input) => state.agentPairingClaim(input),
      renameConnectedAgent: (input) => state.agentConnectRename(input),
      finishAgentConnectPairing: (input) => state.agentConnectFinish(input),
      logger: {
        level: 'warn',
        stream: { write: (line: string) => state.logLines.push(line) },
      },
      nativeRedirectUris: ['beeline://beeline/oidc-callback'],
      webAppOrigins: ['https://web.alpha.example'],
    });
  });

  afterEach(async () => {
    await app.close();
    await database.close();
    await provider.close();
  });
}

export async function ceremony(tenant = alphaTenant): Promise<BindChallenge> {
  const start = await app.inject({
    method: 'GET',
    url: '/auth/oidc/start',
    headers: { host: tenant.host },
  });
  expect(start.statusCode).toBe(302);
  expect(String(start.headers['set-cookie'])).toContain('__Host-beeline_oidc_flow=');
  expect(String(start.headers['set-cookie'])).toContain('Secure');
  const cookie = startCookie(start.headers['set-cookie']);
  const authorization = await fetch(start.headers.location!, { redirect: 'manual' });
  expect(authorization.status).toBe(302);
  const callback = new URL(authorization.headers.get('location')!);
  const result = await app.inject({
    method: 'GET',
    url: `${callback.pathname}${callback.search}`,
    headers: { host: tenant.host, cookie },
  });
  expect(result.statusCode).toBe(200);
  return result.json<BindChallenge>();
}

export async function bindGitHubIdentity(
  identity: Keypair,
  appState: string,
): Promise<Record<string, unknown>> {
  const redirectUri = 'beeline://beeline/github-callback';
  const start = await app.inject({
    method: 'GET',
    url: `/auth/github/start?app_redirect=${encodeURIComponent(redirectUri)}&app_state=${appState}`,
    headers: { host: alphaTenant.host },
  });
  expect(start.statusCode).toBe(302);
  const callback = await app.inject({
    method: 'GET',
    url: `/auth/github/callback?code=github-code&state=${githubState}`,
    headers: { host: alphaTenant.host, cookie: startCookie(start.headers['set-cookie']) },
  });
  expect(callback.statusCode).toBe(302);
  expect(callback.headers.location).toBeDefined();
  const completion = new URL(String(callback.headers.location));
  const challenge = Object.fromEntries(completion.searchParams) as unknown as BindChallenge;
  for (const key of ['protocol', 'kind', 'issued_at', 'expires_at'] as const) {
    (challenge as unknown as Record<string, unknown>)[key] = Number(
      completion.searchParams.get(key),
    );
  }
  const bound = await app.inject({
    method: 'POST',
    url: '/auth/oidc/bind',
    headers: { host: alphaTenant.host },
    payload: { ticket: challenge.ticket, event: bindEvent(challenge, identity) },
  });
  expect(bound.statusCode).toBe(201);
  return bound.json<Record<string, unknown>>();
}
