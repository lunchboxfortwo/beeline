import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { PhoneTokens } from './auth.js';
import type { SqlDatabase } from './database.js';

/**
 * The Google Play reviewer's way in.
 *
 * Play's review policy needs a credential that works from any location with no
 * one-time code, and no GitHub account can give one: with 2FA off GitHub mails
 * a device-verification code to every unfamiliar device, with 2FA on it demands
 * an authenticator code. So one link — `https://usebeeline.app/review/<secret>`
 * — signs the device in as ONE fixed identity that never touches GitHub.
 *
 * The secret is a server-side environment value (`BEELINE_REVIEW_SECRET`); it
 * is never in the repository and is revoked by rotating it. Nothing about a
 * refusal is a hint: an unknown secret, a malformed one, and an unconfigured
 * server all answer exactly alike, and the comparison is constant time over
 * digests so neither the value nor its length leaks. Every attempt is rate
 * limited per client and logged.
 *
 * The identity itself is ordinary except for what it lacks: no GitHub subject,
 * no external link, so it holds no GitHub user token and `PhoneService` refuses
 * it every repository-linking and identity-binding operation (REVIEW_LOCKED_
 * OPERATIONS). It lands in the same welcome Workspace every new sign-in lands
 * in — the reviewer sees the product, not a special build.
 */
export const REVIEW_IDENTITY_ID = createHash('sha256')
  .update('beeline:play-review-identity')
  .digest('hex');
export const REVIEW_IDENTITY_NAME = 'Play Review';
export const REVIEW_IDENTITY_HANDLE = 'play-review';

/** A secret is opaque; only its shape is checked before the constant-time compare. */
const SECRET_SHAPE = /^[A-Za-z0-9_-]{24,128}$/;
const WINDOW_MS = 10 * 60_000;
const MAX_ATTEMPTS_PER_WINDOW = 10;
/** A bound on remembered clients so a flood cannot grow the window map without end. */
const MAX_TRACKED_CLIENTS = 10_000;

/** 32 random bytes, base64url. */
const ONCE_CODE_SHAPE = /^[A-Za-z0-9_-]{43}$/;
const ONCE_CODE_TTL_MS = 5 * 60_000;

export type ReviewRedemption =
  | { readonly status: 'redeemed'; readonly tokens: PhoneTokens }
  | { readonly status: 'refused' }
  | { readonly status: 'rate_limited' };

/** The bare secret, or the secret inside a `https://…/review/<secret>` link. */
function reviewSecretCandidate(candidate: unknown): unknown {
  if (typeof candidate !== 'string' || SECRET_SHAPE.test(candidate)) return candidate;
  try {
    const url = new URL(candidate.trim());
    const segment = url.protocol === 'https:' ? url.pathname.match(/^\/review\/([^/]+)\/?$/)?.[1] : undefined;
    return segment ? decodeURIComponent(segment) : candidate;
  } catch {
    return candidate;
  }
}

const codeDigest = (code: string) => createHash('sha256').update(code, 'utf8').digest('hex');

/** Constant time over fixed-width digests, so neither the value nor its length leaks. */
function secretMatches(candidate: string, expected: string): boolean {
  const digest = (value: string) => createHash('sha256').update(value, 'utf8').digest();
  return timingSafeEqual(digest(candidate), digest(expected));
}

export interface ReviewAccessOptions {
  /** Absent (or blank) disables the link entirely; every request is then an ordinary refusal. */
  readonly secret?: string | undefined;
  readonly mint: () => Promise<PhoneTokens>;
  readonly now?: () => number;
  readonly log?: (message: string, ...values: unknown[]) => void;
  readonly maxAttemptsPerWindow?: number;
  readonly windowMs?: number;
  /**
   * Stores single-use codes (`review_once_codes`): a release-check agent's vault
   * posts the secret server-side and the agent gets a code that signs in once,
   * within minutes. Only the code's digest is kept. Absent refuses every code.
   */
  readonly database?: SqlDatabase;
}

export class ReviewAccess {
  private readonly attempts = new Map<string, { count: number; resetAt: number }>();
  private readonly secret?: string;
  private readonly mint: () => Promise<PhoneTokens>;
  private readonly now: () => number;
  private readonly log: (message: string, ...values: unknown[]) => void;
  private readonly maxAttempts: number;
  private readonly windowMs: number;
  private readonly database: SqlDatabase | undefined;

  constructor(options: ReviewAccessOptions) {
    const secret = options.secret?.trim();
    this.secret = secret ? secret : undefined;
    this.mint = options.mint;
    this.now = options.now ?? (() => Date.now());
    this.log = options.log ?? ((message, ...values) => console.log(message, ...values));
    this.maxAttempts = options.maxAttemptsPerWindow ?? MAX_ATTEMPTS_PER_WINDOW;
    this.windowMs = options.windowMs ?? WINDOW_MS;
    this.database = options.database;
  }

  /** True when a secret is configured; a caller must still not reveal this to a client. */
  get configured(): boolean {
    return this.secret !== undefined;
  }

  async redeem(candidate: unknown, client: string): Promise<ReviewRedemption> {
    if (!this.admit(client)) return this.outcome('rate-limited', client, { status: 'rate_limited' });
    if (!this.secretAccepted(candidate)) return this.outcome('refused', client, { status: 'refused' });
    const tokens = await this.mint();
    this.log('[review-access] redeemed', `client=${client}`, `identity=${tokens.identityId}`);
    return { status: 'redeemed', tokens };
  }

  /** Trades the reusable secret, bare or as its full link, for a code that signs in once. */
  async mintOnce(candidate: unknown, client: string) {
    if (!this.admit(client)) return this.outcome('once rate-limited', client, { status: 'rate_limited' } as const);
    if (!this.database || !this.secretAccepted(reviewSecretCandidate(candidate)))
      return this.outcome('once refused', client, { status: 'refused' } as const);
    const code = randomBytes(32).toString('base64url');
    const expiresAt = this.now() + ONCE_CODE_TTL_MS;
    // Spent and expired codes are worthless; keep only recent rows.
    await this.database.query(`DELETE FROM review_once_codes WHERE expires_at < now() - interval '1 day'`);
    await this.database.query(`INSERT INTO review_once_codes(code_hash,expires_at) VALUES($1,$2)`, [codeDigest(code), new Date(expiresAt)]);
    return this.outcome('once minted', client, { status: 'minted', code, expiresAt } as const);
  }

  /** A replayed, expired or unknown code is refused exactly like a wrong secret. */
  async redeemOnce(candidate: unknown, client: string): Promise<ReviewRedemption> {
    if (!this.admit(client)) return this.outcome('once rate-limited', client, { status: 'rate_limited' });
    const consumed = this.secret !== undefined && this.database && typeof candidate === 'string' &&
      ONCE_CODE_SHAPE.test(candidate) && (await this.database.query(
        `UPDATE review_once_codes SET consumed_at=$2 WHERE code_hash=$1 AND consumed_at IS NULL AND expires_at>$2`,
        [codeDigest(candidate), new Date(this.now())],
      )).rowCount === 1;
    if (!consumed) return this.outcome('once refused', client, { status: 'refused' });
    const tokens = await this.mint();
    this.log('[review-access] once redeemed', `client=${client}`, `identity=${tokens.identityId}`);
    return { status: 'redeemed', tokens };
  }

  private outcome<T>(event: string, client: string, result: T): T {
    this.log(`[review-access] ${event}`, `client=${client}`);
    return result;
  }

  private secretAccepted(candidate: unknown): candidate is string {
    return (
      this.secret !== undefined &&
      typeof candidate === 'string' &&
      SECRET_SHAPE.test(candidate) &&
      secretMatches(candidate, this.secret)
    );
  }

  /** Fixed window per client. Counting every attempt, not only failures, keeps it simple. */
  private admit(client: string): boolean {
    const now = this.now();
    for (const [key, window] of this.attempts)
      if (window.resetAt <= now) this.attempts.delete(key);
    const current = this.attempts.get(client);
    if (!current) {
      if (this.attempts.size >= MAX_TRACKED_CLIENTS) return false;
      this.attempts.set(client, { count: 1, resetAt: now + this.windowMs });
      return true;
    }
    current.count += 1;
    return current.count <= this.maxAttempts;
  }
}

/**
 * `POST /v1/auth/review/once` trades the secret for a single-use link;
 * `POST /v1/auth/review/exchange` redeems a `code` or the `secret`. A rate
 * limit is the only thing a client is told: every other miss, including an
 * unconfigured server, is the same ordinary 404. Null for any other path.
 */
export async function reviewRoute(
  review: ReviewAccess | undefined,
  path: string,
  input: () => Promise<Record<string, unknown>>,
  client: string,
): Promise<{ status: number; body: unknown } | null> {
  if (path !== '/v1/auth/review/once' && path !== '/v1/auth/review/exchange') return null;
  const { code, secret } = await input();
  const result = !review
    ? { status: 'refused' as const }
    : path.endsWith('/once')
      ? await review.mintOnce(secret, client)
      : typeof code === 'string'
        ? await review.redeemOnce(code, client)
        : await review.redeem(secret, client);
  if (result.status === 'redeemed') return { status: 200, body: result.tokens };
  if (result.status === 'minted') {
    return {
      status: 200,
      body: {
        link: `beeline://review/once/${result.code}`,
        webLink: `https://web.usebeeline.app/review/once/${result.code}`,
        expiresAt: new Date(result.expiresAt).toISOString(),
      },
    };
  }
  if (result.status === 'rate_limited') return { status: 429, body: { error: 'too_many_requests' } };
  return { status: 404, body: { error: 'not_found' } };
}
