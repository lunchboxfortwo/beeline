import { key as githubProviderKey } from '../providers/github.js';
import { gitHubAppClientInstallationUrl, gitHubAppClientFetchApp, gitHubAppClientAppJwt, gitHubAppClientMintInstallationToken, gitHubAppClientListDispatchableWorkflows, gitHubAppClientFileBlobSha, gitHubAppClientDispatchProductionWorkflow, gitHubAppClientDispatchWorkflow, gitHubAppClientReadPullRequest, gitHubAppClientReadPullRequestFiles, gitHubAppClientReadPullRequestDiscussion, gitHubAppClientReadBranchHead, gitHubAppClientOpenPullRequestsForBranch, gitHubAppClientReadCommitCheckRollup, gitHubAppClientHasUnfinishedChecks, gitHubAppClientMissingRequiredChecks, gitHubAppClientReadRequiredChecks, gitHubAppClientConfirmNoChecks } from './github-installation-url.js';
import { gitHubAppClientReadJobLog, gitHubAppClientReadRepositoryJson, gitHubAppClientBranchDeletionSafety, gitHubAppClientDeleteBranch, gitHubAppClientReadPullRequestQueue, gitHubAppClientQueueGraphql, gitHubAppClientDequeuePullRequest, gitHubAppClientMergePullRequest, gitHubAppClientClosePullRequest, gitHubAppClientIssuesRequest, gitHubAppClientInstallationAccountId, gitHubAppClientListRepositories, gitHubAppClientCreateRepository, gitHubAppClientBootstrapEmptyRepository, type BootstrapEmptyRepositoryResult, gitHubAppClientUserCanAccessInstallation, gitHubAppClientRepositoryByFullName, gitHubAppClientListUserInstallationIds, gitHubAppClientOrganizationAdmin, gitHubAppClientOrganizationMembership, gitHubAppClientRepositoryStarred, gitHubAppClientStarRepository, gitHubAppClientUserInstallationIds } from './github-read-job-log.js';
import { ExternalServiceTimeoutError, githubFetch } from './external-fetch.js';
import { createHash } from 'node:crypto';

const GITHUB_ISSUER = 'https://github.com';
/** Stable logical audience shared by browser OAuth and monolith phone sign-in. */
export const GITHUB_IDENTITY_AUDIENCE = githubProviderKey;
const DEFAULT_API = 'https://api.github.com';

/** Only GitHub's unresolved answer should be retried as mergeability unknown. */
export function githubMergeability(value: unknown): 'clean' | 'dirty' | 'draft' | 'unknown' | 'other' {
  if (value === 'clean' || value === 'dirty' || value === 'draft') return value;
  if (typeof value === 'string' && value !== 'unknown') return 'other';
  return 'unknown';
}

export function githubHeaders(token?: string): Record<string, string> {
  return {
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
    'user-agent': 'beeline-auth',
    ...(token ? { authorization: `Bearer ${token}` } : {}),
  };
}

/** A production release that is already running. The answer is busy, not an incident. */
export class ProductionReleaseBusyError extends Error {
  constructor() {
    super('busy');
    this.name = 'ProductionReleaseBusyError';
  }
}

export class GitHubHttpError extends Error {
  constructor(
    label: string,
    readonly status: number,
    readonly retryAfter?: string | null,
    readonly detail?: string,
  ) {
    super(`${label} failed: HTTP ${status}`);
    if (this.rateLimited) {
      this.message = `GitHub rate limit; checks readable again at ${new Date(Date.now() + githubRetryDelay(this, 0)).toISOString()}`;
    }
  }

  get rateLimited(): boolean {
    return (this.status === 403 || this.status === 429) && retryAfterTime(this.retryAfter) !== undefined;
  }
}

function githubErrorDetail(body: Record<string, unknown>): string | undefined {
  const errors = Array.isArray(body.errors) ? body.errors : [];
  const details = errors
    .map((entry) => {
      if (!entry || typeof entry !== 'object') return undefined;
      const item = entry as Record<string, unknown>;
      const message = typeof item.message === 'string' ? item.message.trim() : '';
      const field = typeof item.field === 'string' ? item.field.trim() : '';
      const code = typeof item.code === 'string' ? item.code.trim() : '';
      if (message) return message;
      if (field && code) return `${field} (${code})`;
      return undefined;
    })
    .filter((value): value is string => Boolean(value));
  if (details.length) return details.join('; ').slice(0, 240);
  const message = typeof body.message === 'string' ? body.message.trim() : '';
  return message ? message.slice(0, 240) : undefined;
}

function retryAfterTime(value: string | null | undefined): number | undefined {
  if (!value?.trim()) return undefined;
  const seconds = Number(value);
  const time = Number.isFinite(seconds) ? Date.now() + seconds * 1000 : Date.parse(value);
  return Number.isFinite(time) && time >= 0 && time <= 8.64e15 &&
    (!Number.isFinite(seconds) || seconds >= 0) ? time : undefined;
}

export function responseRetryAfter(response: Response): string | null {
  const retry = response.headers.get('retry-after');
  if (retryAfterTime(retry) !== undefined) return retry;
  const reset = response.headers.get('x-ratelimit-reset');
  const epoch = Number(reset);
  if (response.headers.get('x-ratelimit-remaining') === '0' && reset?.trim() &&
      Number.isFinite(epoch) && epoch >= 0 && epoch * 1000 <= 8.64e15) {
    return new Date(epoch * 1000).toUTCString();
  }
  return null;
}

export function transientGitHubError(error: unknown): boolean {
  if (error instanceof GitHubHttpError) return error.rateLimited || error.status === 429 || (error.status >= 500 && error.status < 600);
  if (error instanceof ExternalServiceTimeoutError || error instanceof TypeError || (error instanceof Error && ['TimeoutError', 'AbortError', 'ExternalServiceTimeoutError'].includes(error.name))) return true;
  const code = (error as { code?: string; cause?: { code?: string } } | null);
  return ['ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'ECONNREFUSED', 'UND_ERR_SOCKET'].includes(code?.code ?? code?.cause?.code ?? '');
}

export function githubRetryDelay(error: unknown, fallback: number): number {
  const value = error instanceof GitHubHttpError ? error.retryAfter : undefined;
  if (!value) return fallback;
  const seconds = Number(value);
  const delay = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - Date.now();
  return Number.isFinite(delay) ? Math.max(fallback, delay) : fallback;
}

/** A listed workflow whose file or runs are gone is not dispatchable; auth/permission failures are not this. */
export function isMissingGitHubResource(error: unknown): boolean {
  return error instanceof GitHubHttpError && error.status === 404;
}

export class GitHubCredentialRejectedError extends Error {}

/** A GitHub refusal with GitHub's own explanation, when it gave one. */
export class GitHubRequestError extends GitHubHttpError {
  constructor(
    label: string,
    status: number,
    readonly reason?: string,
    retryAfter?: string | null,
  ) {
    super(label, status, retryAfter);
    if (reason) this.message = `${this.message}: ${reason}`;
  }
}

/** An explicit integration permission refusal from a head-check registration read. */
export class GitHubCheckPermissionError extends GitHubRequestError {}

async function jsonResponseObject(
  response: Response,
  label: string,
): Promise<Record<string, unknown>> {
  let body: unknown;
  try {
    body = await response.json();
  } catch (error) {
    if (error instanceof ExternalServiceTimeoutError) throw error;
    if (!response.ok) throw new GitHubHttpError(label, response.status, responseRetryAfter(response));
    throw new Error(`${label} returned invalid JSON`);
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    if (!response.ok) throw new GitHubHttpError(label, response.status, responseRetryAfter(response));
    throw new Error(`${label} returned invalid JSON`);
  }
  return body as Record<string, unknown>;
}

export async function jsonObject(response: Response, label: string): Promise<Record<string, unknown>> {
  const body = await jsonResponseObject(response, label);
  if (!response.ok) throw new GitHubHttpError(label, response.status, responseRetryAfter(response), githubErrorDetail(body));
  return body;
}

/** Some App endpoints (e.g. GET /app/installations) answer a bare JSON array, not an envelope. */
export async function jsonArray(response: Response, label: string): Promise<Record<string, unknown>[]> {
  if (!response.ok) throw new GitHubHttpError(label, response.status, responseRetryAfter(response));
  let body: unknown;
  try {
    body = await response.json();
  } catch (error) {
    if (error instanceof ExternalServiceTimeoutError) throw error;
    throw new Error(`${label} returned invalid JSON`);
  }
  if (!Array.isArray(body)) {
    throw new GitHubHttpError(label, response.status, responseRetryAfter(response));
  }
  for (const entry of body) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`${label} entry is invalid`);
    }
  }
  return body as Record<string, unknown>[];
}

export interface GitHubOAuthConfig {
  clientId: string;
  clientSecret: string;
  authorizationEndpoint?: string;
  tokenEndpoint?: string;
  apiBaseUrl?: string;
}

export interface GitHubIdentity {
  issuer: typeof GITHUB_ISSUER;
  audience: string;
  subject: string;
  login: string;
  /** Human-facing GitHub profile name. Login remains the canonical handle. */
  displayName?: string;
  /** Server-side credential used to prove installation membership and create personal repos. */
  accessToken: string;
  /** GitHub OAuth refresh grant token; user-to-server tokens expire after 8 hours. */
  refreshToken?: string;
  /** Access-token lifetime in seconds, as reported by the token endpoint. */
  tokenExpiresIn?: number;
}

/** GitHub OAuth is only an account lookup proof; the Nostr key bind stays unchanged. */
export class GitHubOAuthClient {
  readonly config: Required<GitHubOAuthConfig>;

  constructor(config: GitHubOAuthConfig) {
    if (!config.clientId.trim() || !config.clientSecret.trim()) {
      throw new Error('GitHub OAuth client id and secret are required');
    }
    this.config = {
      clientId: config.clientId,
      clientSecret: config.clientSecret,
      authorizationEndpoint:
        config.authorizationEndpoint ?? 'https://github.com/login/oauth/authorize',
      tokenEndpoint: config.tokenEndpoint ?? 'https://github.com/login/oauth/access_token',
      apiBaseUrl: config.apiBaseUrl ?? DEFAULT_API,
    };
  }

  authorizationUrl(input: { state: string; codeChallenge: string; redirectUri?: string }): string {
    const url = new URL(this.config.authorizationEndpoint);
    url.searchParams.set('client_id', this.config.clientId);
    if (input.redirectUri) url.searchParams.set('redirect_uri', input.redirectUri);
    url.searchParams.set('state', input.state);
    url.searchParams.set('code_challenge', input.codeChallenge);
    url.searchParams.set('code_challenge_method', 'S256');
    return url.toString();
  }

  async exchangeCode(
    code: string,
    redirectUri: string,
    codeVerifier?: string,
  ): Promise<GitHubIdentity> {
    const tokenResponse = await githubFetch(this.config.tokenEndpoint, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify({
        client_id: this.config.clientId,
        client_secret: this.config.clientSecret,
        code,
        redirect_uri: redirectUri,
        ...(codeVerifier ? { code_verifier: codeVerifier } : {}),
      }),
    });
    const tokenBody = await jsonObject(tokenResponse, 'GitHub OAuth exchange');
    const accessToken = typeof tokenBody.access_token === 'string' ? tokenBody.access_token : '';
    if (!accessToken) throw new Error('GitHub OAuth response is missing access_token');
    const refreshToken = typeof tokenBody.refresh_token === 'string' ? tokenBody.refresh_token : '';
    const tokenExpiresIn =
      typeof tokenBody.expires_in === 'number' && Number.isFinite(tokenBody.expires_in)
        ? tokenBody.expires_in
        : undefined;
    const userBody = await jsonObject(
      await githubFetch(`${this.config.apiBaseUrl}/user`, {
        headers: githubHeaders(accessToken),
      }),
      'GitHub user lookup',
    );
    const id = typeof userBody.id === 'number' ? userBody.id : NaN;
    const login = typeof userBody.login === 'string' ? userBody.login : '';
    const displayName = typeof userBody.name === 'string' ? userBody.name.trim() : '';
    if (!Number.isSafeInteger(id) || id <= 0 || !login)
      throw new Error('GitHub user response is invalid');
    return {
      issuer: GITHUB_ISSUER,
      audience: GITHUB_IDENTITY_AUDIENCE,
      subject: String(id),
      login,
      ...(displayName ? { displayName } : {}),
      accessToken,
      ...(refreshToken ? { refreshToken } : {}),
      ...(tokenExpiresIn !== undefined ? { tokenExpiresIn } : {}),
    };
  }

  /** Exchanges a refresh token for a fresh user-to-server access token (GitHub OAuth refresh grant). */
  async refreshUserToken(
    refreshToken: string,
  ): Promise<{ accessToken: string; refreshToken?: string; tokenExpiresIn?: number }> {
    const tokenResponse = await githubFetch(this.config.tokenEndpoint, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify({
        client_id: this.config.clientId,
        client_secret: this.config.clientSecret,
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
      }),
    });
    const tokenBody = await jsonResponseObject(tokenResponse, 'GitHub OAuth refresh');
    if (
      tokenBody.error === 'bad_refresh_token' ||
      tokenBody.error === 'invalid_grant' ||
      tokenBody.error === 'expired_token'
    ) {
      throw new GitHubCredentialRejectedError('GitHub refresh grant rejected');
    }
    if (!tokenResponse.ok) throw new GitHubHttpError('GitHub OAuth refresh', tokenResponse.status);
    const accessToken = typeof tokenBody.access_token === 'string' ? tokenBody.access_token : '';
    if (!accessToken) throw new Error('GitHub OAuth refresh response is missing access_token');
    const nextRefreshToken =
      typeof tokenBody.refresh_token === 'string' ? tokenBody.refresh_token : '';
    const tokenExpiresIn =
      typeof tokenBody.expires_in === 'number' && Number.isFinite(tokenBody.expires_in)
        ? tokenBody.expires_in
        : undefined;
    return {
      accessToken,
      ...(nextRefreshToken ? { refreshToken: nextRefreshToken } : {}),
      ...(tokenExpiresIn !== undefined ? { tokenExpiresIn } : {}),
    };
  }
}

export type { BootstrapEmptyRepositoryResult };

export interface GitHubAppConfig {
  appId: string;
  privateKey: string;
  slug: string;
  apiBaseUrl?: string;
}

export interface GitHubInstallationToken {
  token: string;
  expiresAt: string;
}

export interface GitHubInstallationRepository {
  id: number;
  installationId: number;
  name: string;
  fullName: string;
  remote: string;
  defaultBranch: string;
  /** Repository website configured in GitHub, when present. */
  homepage?: string;
  /** GitHub's `private` flag; an absent flag is treated as private. */
  private: boolean;
  /** GitHub's repository-level auto-merge toggle; an absent flag is treated as off. */
  allowAutoMerge: boolean;
}

export interface GitHubDispatchableWorkflow {
  readonly id: number;
  readonly name: string;
  readonly lastRunAt?: number;
  readonly conclusion?: string;
}

/** A listed workflow or suite GitHub has not finished. An unreadable row stays open. */
export function registrationStillOpen(item: unknown): boolean {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return true;
  const status = (item as { status?: unknown }).status;
  return typeof status !== 'string' || status !== 'completed';
}

/**
 * Installed apps get a check suite even when they never add a check run.
 * Those suites stay queued forever and are not pending work. A suite that
 * already has runs, or that omits its run count, still blocks.
 */
export function suiteHasUnfinishedRuns(item: unknown): boolean {
  if (!registrationStillOpen(item)) return false;
  if (!item || typeof item !== 'object' || Array.isArray(item)) return true;
  const count = (item as { latest_check_runs_count?: unknown }).latest_check_runs_count;
  if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) return true;
  return count > 0;
}

/** A branch-protection requirement. `appId` null accepts the context from any GitHub App. */
export type RequiredCheck = { readonly name: string; readonly appId: number | null };

/**
 * `checks` carries the GitHub App that must report each context. The legacy
 * `contexts` list is only the names, so it must not widen an app-pinned check
 * into a match against any app.
 */
export function requiredChecks(body: Record<string, unknown>): RequiredCheck[] {
  const checks = body.checks;
  const contexts = body.contexts;
  if (!Array.isArray(checks) && !Array.isArray(contexts))
    throw new Error('GitHub required status checks are invalid');
  const required: RequiredCheck[] = [];
  const named = new Set<string>();
  if (Array.isArray(checks)) {
    for (const check of checks) {
      if (!check || typeof check !== 'object' || Array.isArray(check)) continue;
      const context = (check as { context?: unknown }).context;
      if (typeof context !== 'string' || !context) continue;
      const rawApp = (check as { app_id?: unknown }).app_id;
      // -1 is GitHub's explicit "any app". Null and omission mean the same.
      const appId = typeof rawApp === 'number' && Number.isSafeInteger(rawApp) && rawApp > 0
        ? rawApp
        : null;
      required.push({ name: context, appId });
      named.add(context);
    }
  }
  if (Array.isArray(contexts)) {
    for (const context of contexts) {
      if (typeof context === 'string' && context && !named.has(context))
        required.push({ name: context, appId: null });
    }
  }
  return required;
}

/** REST `app.id` is GraphQL `App.databaseId` on the check run's suite. */
export function checkRunAppId(context: Record<string, unknown>): number | null {
  const id = (context.checkSuite as { app?: { databaseId?: unknown } })?.app?.databaseId;
  return typeof id === 'number' && Number.isSafeInteger(id) && id > 0 ? id : null;
}

/** Skipped and neutral do not block a merge on GitHub, so they count as done and green. */
export const nonBlockingCheckStates: readonly string[] = ['passed', 'skipped', 'neutral'];

export interface GitHubCheckRollup {
  readonly state: 'passed' | 'failed' | 'pending';
  readonly total: number;
  /** Registered workflows or suites still running, even without contexts. */
  readonly pendingRegistrations?: boolean;
  readonly failing: readonly string[];
  readonly checks: readonly {
    readonly name: string;
    readonly status: 'passed' | 'failed' | 'pending' | 'cancelled' | 'skipped' | 'neutral';
    readonly conclusion?: string;
    readonly url?: string;
  }[];
  /** The base branch's required checks, present when the read named a base branch. */
  readonly required?: readonly RequiredCheck[];
  /** Passed contexts with the GitHub App that reported each one. */
  readonly passedContexts?: readonly RequiredCheck[];
}

export function repositoryPath(fullName: string): string {
  const parts = fullName.split('/');
  if (parts.length !== 2 || parts.some((part) => !part))
    throw new Error('invalid GitHub repository');
  return parts.map((part) => encodeURIComponent(part)).join('/');
}

/** Recognize workflow_dispatch under the top-level YAML `on` key without treating comments as config. */
export function hasWorkflowDispatch(source: string): boolean {
  const lines = source.split(/\r?\n/);
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    if (/^\s|^\s*#/.test(line)) continue;
    const match = /^(?:on|'on'|"on")\s*:\s*(.*?)\s*$/.exec(line);
    if (!match) continue;
    const inline = match[1]!.replace(/\s+#.*$/, '');
    if (/(?:^|[\s,[{])workflow_dispatch(?:[\s,\]}:]|$)/.test(inline)) return true;
    let childIndent: number | undefined;
    for (let child = index + 1; child < lines.length; child++) {
      const candidate = lines[child]!;
      if (!candidate.trim() || /^\s*#/.test(candidate)) continue;
      if (!/^\s/.test(candidate)) break;
      const indent = /^\s*/.exec(candidate)![0].length;
      childIndent ??= indent;
      if (
        indent === childIndent &&
        /^\s+(?:workflow_dispatch|'workflow_dispatch'|"workflow_dispatch")\s*:/.test(candidate)
      ) {
        return true;
      }
    }
  }
  return false;
}

export interface GitHubAppInstallation {
  installationId: number;
  account: GitHubInstallationAccount;
}

/**
 * A user's own membership in an organization, as their token reports it.
 * 'unknown' means GitHub would not answer — never treat it as a denial.
 */
export type GitHubOrganizationMembership = 'active' | 'pending' | 'none' | 'unknown';

export interface GitHubInstallationAccount {
  id: string;
  login: string;
  type: 'User' | 'Organization';
  avatarUrl?: string;
  repositorySelection: 'all' | 'selected';
}

export type GitHubAppClientCtx = { service: GitHubAppClient; config: Required<GitHubAppConfig> };
type ClientTail<F extends (ctx: GitHubAppClientCtx, ...args: never[]) => unknown> = F extends (ctx: GitHubAppClientCtx, ...args: infer A) => unknown ? A : never;

export class GitHubAppClient {
  readonly #config: Required<GitHubAppConfig>;
  readonly #ctx: GitHubAppClientCtx;

  constructor(config: GitHubAppConfig) {
    if (!/^\d+$/.test(config.appId) || !config.privateKey.trim() || !config.slug.trim()) {
      throw new Error('GitHub App id, slug, and private key are required');
    }
    this.#config = { ...config, apiBaseUrl: config.apiBaseUrl ?? DEFAULT_API };
    this.#ctx = { service: this, config: this.#config };
  }

  // Tokens from different repositories share one installation quota. Keep only
  // token digests in the scope map; mint caching preserves the exact grant.
  readonly #tokenScopes = new Map<string, { installationId: number; expiresAt: number }>();
  readonly #tokens = new Map<string, GitHubInstallationToken>();
  readonly #mints = new Map<string, Promise<GitHubInstallationToken>>();
  readonly #retryAt = new Map<string, number>();
  #activeRequests = 0;
  readonly #requestQueue: Array<() => void> = [];

  #rateLimitStore?: {
    get(installationId: number): Promise<number>;
    set(installationId: number, retryAt: number): Promise<void>;
  };


  /** Shared server storage makes an installation cooldown survive deploys and replicas. */
  setRateLimitStore(store: { get(installationId: number): Promise<number>; set(installationId: number, retryAt: number): Promise<void> }): void {
    this.#rateLimitStore = store;
  }


  async request(input: string | URL, init: RequestInit = {}): Promise<Response> {
    if (this.#activeRequests >= 4) await new Promise<void>(resolve => this.#requestQueue.push(resolve));
    else this.#activeRequests++;
    try {
      const token = new Headers(init.headers).get('authorization')?.replace(/^Bearer /, '');
      const digest = token ? createHash('sha256').update(token).digest('hex') : '';
      const scope = this.#tokenScopes.get(digest);
      const mint = new URL(input).pathname.match(/\/app\/installations\/(\d+)\/access_tokens$/);
      const installationId = mint ? Number(mint[1]) : scope?.installationId;
      const key = installationId ? `installation:${installationId}` : `token:${digest}`;
      const sharedRetryAt = installationId && this.#rateLimitStore
        ? await this.#rateLimitStore.get(installationId) : 0;
      const retryAt = Math.max(this.#retryAt.get(key) ?? 0, sharedRetryAt);
      if (retryAt > Date.now())
        throw new GitHubHttpError('GitHub installation cooldown', 429, new Date(retryAt).toUTCString());
      this.#retryAt.delete(key);
      const response = await githubFetch(input, init);
      const retry = responseRetryAfter(response);
      if (retry && (response.status === 403 || response.status === 429 || response.headers.get('x-ratelimit-remaining') === '0')) {
        const until = retryAfterTime(retry)!;
        this.#retryAt.set(key, until);
        if (installationId && this.#rateLimitStore) await this.#rateLimitStore.set(installationId, until);
      }
      return response;
    } finally {
      const next = this.#requestQueue.shift();
      if (next) next();
      else this.#activeRequests--;
    }
  }
  installationUrl(...a: ClientTail<typeof gitHubAppClientInstallationUrl>) { return gitHubAppClientInstallationUrl(this.#ctx, ...a); }


  /**
   * The STATE-LESS public install URL for this App — the shareable link handed
   * to a repository OWNER who does not use Beeline themselves. Unlike
   * {@link installationUrl} it carries no flow state, so anyone can open it:
   * completing the installation records through the normal webhook/reconcile
   * path, never through the sharer's session.
   */
  get publicInstallUrl(): string {
    return `https://github.com/apps/${this.#config.slug}/installations/new`;
  }
  /** THIS App's own live configuration (GET /app, App-JWT authenticated). */
  fetchApp() { return gitHubAppClientFetchApp(this.#ctx); }
  appJwt() { return gitHubAppClientAppJwt(this.#ctx); }


  /** Drop every grant for this installation; detached mints cannot refill the cache. */
  invalidateInstallationTokens(installationId: number): void {
    const prefix = `[${installationId},`;
    for (const key of this.#tokens.keys()) if (key.startsWith(prefix)) this.#tokens.delete(key);
    for (const key of this.#mints.keys()) if (key.startsWith(prefix)) this.#mints.delete(key);
  }


  async installationToken(
    installationId: number,
    options: {
      repositoryIds?: readonly number[];
      /** Explicit permission downgrade sent verbatim to GitHub's token mint. */
      permissions?: Readonly<Record<string, string>>;
    } = {},
  ): Promise<GitHubInstallationToken> {
    if (!Number.isSafeInteger(installationId) || installationId <= 0) {
      throw new Error('invalid GitHub installation id');
    }
    const now = Date.now();
    for (const [key, value] of this.#tokens) if (Date.parse(value.expiresAt) <= now + 5 * 60_000) this.#tokens.delete(key);
    for (const [key, value] of this.#tokenScopes) if (value.expiresAt <= now) this.#tokenScopes.delete(key);
    const key = JSON.stringify([installationId, [...(options.repositoryIds ?? [])].sort((a,b) => a-b),
      options.permissions === undefined ? null : Object.entries(options.permissions).sort(([a],[b]) => a.localeCompare(b))]);
    const cached = this.#tokens.get(key);
    if (cached) return { ...cached };
    const pending = this.#mints.get(key);
    if (pending) return { ...await pending };
    const mint = this.mintInstallationToken(installationId, options).then(value => {
      this.#tokenScopes.set(createHash('sha256').update(value.token).digest('hex'),
        { installationId, expiresAt: Date.parse(value.expiresAt) });
      if (this.#mints.get(key) === mint && Date.parse(value.expiresAt) > Date.now() + 5 * 60_000)
        this.#tokens.set(key, value);
      return value;
    });
    this.#mints.set(key, mint);
    try { return { ...await mint }; }
    finally { if (this.#mints.get(key) === mint) this.#mints.delete(key); }
  }
  mintInstallationToken(...a: ClientTail<typeof gitHubAppClientMintInstallationToken>) { return gitHubAppClientMintInstallationToken(this.#ctx, ...a); }
  listDispatchableWorkflows(...a: ClientTail<typeof gitHubAppClientListDispatchableWorkflows>) { return gitHubAppClientListDispatchableWorkflows(this.#ctx, ...a); }
  fileBlobSha(...a: ClientTail<typeof gitHubAppClientFileBlobSha>) { return gitHubAppClientFileBlobSha(this.#ctx, ...a); }
  dispatchProductionWorkflow(...a: ClientTail<typeof gitHubAppClientDispatchProductionWorkflow>) { return gitHubAppClientDispatchProductionWorkflow(this.#ctx, ...a); }
  dispatchWorkflow(...a: ClientTail<typeof gitHubAppClientDispatchWorkflow>) { return gitHubAppClientDispatchWorkflow(this.#ctx, ...a); }
  readPullRequest(...a: ClientTail<typeof gitHubAppClientReadPullRequest>) { return gitHubAppClientReadPullRequest(this.#ctx, ...a); }
  readPullRequestFiles(...a: ClientTail<typeof gitHubAppClientReadPullRequestFiles>) { return gitHubAppClientReadPullRequestFiles(this.#ctx, ...a); }
  readPullRequestDiscussion(...a: ClientTail<typeof gitHubAppClientReadPullRequestDiscussion>) { return gitHubAppClientReadPullRequestDiscussion(this.#ctx, ...a); }
  readBranchHead(...a: ClientTail<typeof gitHubAppClientReadBranchHead>) { return gitHubAppClientReadBranchHead(this.#ctx, ...a); }
  openPullRequestsForBranch(...a: ClientTail<typeof gitHubAppClientOpenPullRequestsForBranch>) { return gitHubAppClientOpenPullRequestsForBranch(this.#ctx, ...a); }
  readCommitCheckRollup(...a: ClientTail<typeof gitHubAppClientReadCommitCheckRollup>) { return gitHubAppClientReadCommitCheckRollup(this.#ctx, ...a); }
  readRequiredChecks(...a: ClientTail<typeof gitHubAppClientReadRequiredChecks>) { return gitHubAppClientReadRequiredChecks(this.#ctx, ...a); }
  hasUnfinishedChecks(...a: ClientTail<typeof gitHubAppClientHasUnfinishedChecks>) { return gitHubAppClientHasUnfinishedChecks(this.#ctx, ...a); }
  missingRequiredChecks(...a: ClientTail<typeof gitHubAppClientMissingRequiredChecks>) { return gitHubAppClientMissingRequiredChecks(this.#ctx, ...a); }
  confirmNoChecks(...a: ClientTail<typeof gitHubAppClientConfirmNoChecks>) { return gitHubAppClientConfirmNoChecks(this.#ctx, ...a); }
  readJobLog(...a: ClientTail<typeof gitHubAppClientReadJobLog>) { return gitHubAppClientReadJobLog(this.#ctx, ...a); }
  readRepositoryJson(...a: ClientTail<typeof gitHubAppClientReadRepositoryJson>) { return gitHubAppClientReadRepositoryJson(this.#ctx, ...a); }
  branchDeletionSafety(...a: ClientTail<typeof gitHubAppClientBranchDeletionSafety>) { return gitHubAppClientBranchDeletionSafety(this.#ctx, ...a); }
  deleteBranch(...a: ClientTail<typeof gitHubAppClientDeleteBranch>) { return gitHubAppClientDeleteBranch(this.#ctx, ...a); }
  readPullRequestQueue(...a: ClientTail<typeof gitHubAppClientReadPullRequestQueue>) { return gitHubAppClientReadPullRequestQueue(this.#ctx, ...a); }
  queueGraphql(...a: ClientTail<typeof gitHubAppClientQueueGraphql>) { return gitHubAppClientQueueGraphql(this.#ctx, ...a); }
  dequeuePullRequest(...a: ClientTail<typeof gitHubAppClientDequeuePullRequest>) { return gitHubAppClientDequeuePullRequest(this.#ctx, ...a); }
  mergePullRequest(...a: ClientTail<typeof gitHubAppClientMergePullRequest>) { return gitHubAppClientMergePullRequest(this.#ctx, ...a); }
  closePullRequest(...a: ClientTail<typeof gitHubAppClientClosePullRequest>) { return gitHubAppClientClosePullRequest(this.#ctx, ...a); }
  issuesRequest(...a: ClientTail<typeof gitHubAppClientIssuesRequest>) { return gitHubAppClientIssuesRequest(this.#ctx, ...a); }


  #installationAccountFrom(body: Record<string, unknown>): GitHubInstallationAccount {
    const account = body.account;
    const accountRecord =
      account && typeof account === 'object' && !Array.isArray(account)
        ? (account as Record<string, unknown>)
        : undefined;
    const id = accountRecord?.id;
    const login = accountRecord?.login;
    const type = accountRecord?.type;
    const avatarUrl = accountRecord?.avatar_url;
    const repositorySelection = body.repository_selection;
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) {
      throw new Error('GitHub installation account is invalid');
    }
    if (
      typeof login !== 'string' ||
      !login ||
      (type !== 'User' && type !== 'Organization') ||
      (repositorySelection !== 'all' && repositorySelection !== 'selected')
    ) {
      throw new Error('GitHub installation account is invalid');
    }
    return {
      id: String(id),
      login,
      type,
      ...(typeof avatarUrl === 'string' && avatarUrl ? { avatarUrl } : {}),
      repositorySelection,
    };
  }


  async installationAccount(installationId: number): Promise<GitHubInstallationAccount> {
    const body = await jsonObject(
      await this.request(`${this.#config.apiBaseUrl}/app/installations/${installationId}`, {
        headers: githubHeaders(await this.appJwt()),
      }),
      'GitHub installation lookup',
    );
    return this.#installationAccountFrom(body);
  }


  /**
   * Every installation of THIS App, authenticated by the App JWT alone.
   *
   * GET /user/installations is keyed to one OAuth token's visibility and is
   * blind to organization installations; the App's own credential sees them
   * all, so server-side reconciliation can discover an install whose callback
   * never persisted without asking the owner to re-run the flow.
   */
  async listInstallations(): Promise<GitHubAppInstallation[]> {
    const installations: GitHubAppInstallation[] = [];
    for (let page = 1; ; page++) {
      // GitHub answers this endpoint with a BARE array of installations —
      // unlike GET /user/installations' {total_count, installations} envelope.
      const entries = await jsonArray(
        await this.request(`${this.#config.apiBaseUrl}/app/installations?per_page=100&page=${page}`, {
          headers: githubHeaders(await this.appJwt()),
        }),
        'GitHub app installation list',
      );
      for (const record of entries) {
        // A suspended installation must never be re-recorded as active.
        if (record.suspended_at) continue;
        const id = record.id;
        if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) {
          throw new Error('GitHub app installation entry is invalid');
        }
        installations.push({ installationId: id, account: this.#installationAccountFrom(record) });
      }
      if (entries.length < 100) return installations;
    }
  }
  installationAccountId(...a: ClientTail<typeof gitHubAppClientInstallationAccountId>) { return gitHubAppClientInstallationAccountId(this.#ctx, ...a); }
  listRepositories(...a: ClientTail<typeof gitHubAppClientListRepositories>) { return gitHubAppClientListRepositories(this.#ctx, ...a); }
  createRepository(...a: ClientTail<typeof gitHubAppClientCreateRepository>) { return gitHubAppClientCreateRepository(this.#ctx, ...a); }
  bootstrapEmptyRepository(...a: ClientTail<typeof gitHubAppClientBootstrapEmptyRepository>) { return gitHubAppClientBootstrapEmptyRepository(this.#ctx, ...a); }
  userCanAccessInstallation(...a: ClientTail<typeof gitHubAppClientUserCanAccessInstallation>) { return gitHubAppClientUserCanAccessInstallation(this.#ctx, ...a); }
  repositoryByFullName(...a: ClientTail<typeof gitHubAppClientRepositoryByFullName>) { return gitHubAppClientRepositoryByFullName(this.#ctx, ...a); }
  listUserInstallationIds(...a: ClientTail<typeof gitHubAppClientListUserInstallationIds>) { return gitHubAppClientListUserInstallationIds(this.#ctx, ...a); }
  organizationAdmin(...a: ClientTail<typeof gitHubAppClientOrganizationAdmin>) { return gitHubAppClientOrganizationAdmin(this.#ctx, ...a); }
  organizationMembership(...a: ClientTail<typeof gitHubAppClientOrganizationMembership>) { return gitHubAppClientOrganizationMembership(this.#ctx, ...a); }
  repositoryStarred(...a: ClientTail<typeof gitHubAppClientRepositoryStarred>) { return gitHubAppClientRepositoryStarred(this.#ctx, ...a); }
  starRepository(...a: ClientTail<typeof gitHubAppClientStarRepository>) { return gitHubAppClientStarRepository(this.#ctx, ...a); }
  userInstallationIds(...a: ClientTail<typeof gitHubAppClientUserInstallationIds>) { return gitHubAppClientUserInstallationIds(this.#ctx, ...a); }
}
