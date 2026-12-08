import type { IncomingMessage, ServerResponse } from 'node:http';
import { parseMobileMinimum } from '@beeline/api-contract/mobile-minimum';
import type { SqlDatabase } from './database.js';
import type { FeedbackLoop } from './feedback.js';
import { notifyFeedbackShipped, servingFeedbackRelease, type ReleaseIdentity } from './feedback-shipped.js';
import type { HelperVersionGate } from './helper-version-gate.js';
import type { LiveHub } from './live.js';
import { writeMobileMinimum } from './mobile-minimum.js';
import { bearerSecretMatches, body, json, type ServerOptions } from './server.js';

interface ReleaseNotifyInput extends ReleaseIdentity {
  readonly changelogUrl: string;
}

type ReleaseListener = (release: ReleaseIdentity) => void;

function sendHelperRelease(listener: ReleaseListener, release: ReleaseIdentity): void {
  try {
    listener(release);
  } catch (error) {
    console.error('[release] helper socket send failed', error);
  }
}

function required(value: string, field: string): string {
  const trimmed = value.trim();
  if (!trimmed) throw new Error(`${field} is required`);
  return trimmed;
}

interface ReleaseNotifierOptions {
  /** Absent = the notify endpoint refuses like any wrong secret. */
  readonly secret?: string;
  readonly live?: LiveHub;
  /** Tells reporting agents when a published release serving production contains their fix. */
  readonly feedback?: FeedbackLoop;
}

/**
 * Thin wrapper so `index.ts` wires this exactly like `ReviewAccess`: a
 * shared secret gates the HTTP endpoint (`server.ts`).
 */
export class ReleaseNotifier {
  private readonly listeners = new Set<ReleaseListener>();
  private reading = false;
  private initialized = false;
  private lastRelease: ReleaseIdentity | undefined;

  constructor(
    private readonly database: SqlDatabase,
    private readonly options: ReleaseNotifierOptions = {},
  ) {
    options.live?.subscribeAll((event) => {
      if (event.type === 'helper-release') this.accept(event);
    });
    options.live?.subscribeResync(() => this.readOnce(true));
  }

  get secret() {
    return this.options.secret;
  }

  async notifyReleaseDelivered(input: ReleaseNotifyInput) {
    required(input.changelogUrl, 'changelogUrl');
    const release = {
      version: required(input.version, 'version'),
      sha: required(input.sha, 'sha'),
    };
    await this.database.query(
      `INSERT INTO helper_release_notifications(singleton,version,sha) VALUES(true,$1,$2)
       ON CONFLICT(singleton) DO UPDATE SET version=EXCLUDED.version,sha=EXCLUDED.sha,announced_at=now()`,
      [release.version, release.sha],
    );
    this.accept(release);
    return { notified: 0, skipped: 0 };
  }

  notifyReleasePublished(release: ReleaseIdentity) {
    const { feedback } = this.options;
    return feedback ? notifyFeedbackShipped(this.database, feedback, release) : 0;
  }

  /** One initial read per process; commit notifications and reconnects carry later changes. */
  subscribeHelperRelease(listener: ReleaseListener): () => void {
    this.listeners.add(listener);
    if (this.lastRelease) sendHelperRelease(listener, this.lastRelease);
    this.readOnce(false);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private async readOnce(force: boolean) {
    if (this.reading || (!force && this.initialized)) return;
    this.reading = true;
    const seenBeforeRead = this.lastRelease;
    try {
      const { rows: [release] } = await this.database.query<ReleaseIdentity>(
        `SELECT version,sha FROM helper_release_notifications WHERE singleton=true`,
      );
      // A commit may reach LISTEN while this covering read is in flight.
      if (release && this.lastRelease === seenBeforeRead) this.accept(release);
      this.initialized = true;
    } catch (error) {
      console.error('[release] reconcile failed', error);
    } finally {
      this.reading = false;
    }
  }

  private accept(release: ReleaseIdentity): void {
    // A channel promotion can repoint latest at the already announced next
    // build. Every committed notice invalidates manifests, even for that same identity.
    this.lastRelease = release;
    for (const listener of this.listeners) sendHelperRelease(listener, release);
  }
}

export async function routeReleaseNotification(
  pathname: string,
  request: IncomingMessage,
  response: ServerResponse,
  { releaseNotify: notifier, database }: ServerOptions,
  helperVersionGate: HelperVersionGate,
): Promise<boolean> {
  const published = pathname === '/v1/releases/feedback-shipped';
  const mobileMinimum = pathname === '/v1/releases/mobile-minimum';
  const helperMinimum = pathname === '/v1/releases/helper-minimum';
  if (!published && !mobileMinimum && !helperMinimum && pathname !== '/v1/releases/notify') return false;
  if (!notifier?.secret || !bearerSecretMatches(notifier.secret, request)) {
    if (!mobileMinimum && !helperMinimum) throw new Error('release notify access denied');
    json(response, 403, { error: 'release_notify_access_denied' });
    return true;
  }
  const input = await body(request);
  if (mobileMinimum) {
    const minimum = parseMobileMinimum(input);
    const { platform } = input;
    if (!minimum || (platform !== 'android' && platform !== 'ios')) {
      json(response, 400, { error: 'platform, valid minVersion and reason required' });
    } else {
      await writeMobileMinimum(database, platform, minimum);
      json(response, 200, { platform, ...minimum });
    }
  } else if (helperMinimum) {
    if (typeof input.minVersion !== 'string') {
      json(response, 400, { error: 'minVersion_required' });
      return true;
    }
    try {
      helperVersionGate.raise(input.minVersion);
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'invalid minimum helper version';
      json(response, reason.includes('cannot decrease') ? 409 : 400, { error: reason });
      return true;
    }
    json(response, 200, { minVersion: helperVersionGate.minimum });
  } else if (published) {
    const release = servingFeedbackRelease();
    if (!release || input.version !== release.version || input.sha !== release.sha) {
      json(response, 409, { error: 'release_not_serving' });
    } else {
      json(response, 200, { notified: await notifier.notifyReleasePublished(release) });
    }
  } else {
    const { version, sha, changelogUrl } = input;
    if (typeof version !== 'string' || typeof sha !== 'string' || typeof changelogUrl !== 'string')
      throw new Error('version, sha and changelogUrl are required');
    json(response, 200, await notifier.notifyReleaseDelivered({ version, sha, changelogUrl }));
  }
  return true;
}
