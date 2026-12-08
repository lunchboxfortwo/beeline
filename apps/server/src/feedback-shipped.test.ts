import { afterEach, vi } from 'vitest';
import type { AddressInfo } from 'node:net';
import {
  AGENT,
  CONFIG,
  CORNER,
  FIX_URL,
  OUTSIDER,
  REPOSITORY,
  ROOM,
  TRIAGE,
  SYSTEM_IDENTITY_ID,
  describe,
  expect,
  fixtureScope5,
  it,
  report,
  rootFixture,
  triageTurn,
  type FeedbackPullRequests,
} from './test-support-feedback.test-support.js';
import { notifyFeedbackFixed, type FeedbackLoop } from './feedback.js';
import { notifyFeedbackShipped } from './feedback-shipped.js';
import { applyFeedbackDispositions } from './feedback-dispositions.js';
import type { CommandRow } from './agent-command.js';
import type { AfterCommit } from './institutional-memory-embeddings.js';
import { FEEDBACK_TRIAGE_CONTRACT } from './feedback-triage-workflow.js';
import { handoff, saveWorkflow, startWorkflow } from './workflow-runs.js';
import { ReleaseNotifier } from './release-notify.js';
import { FeedbackGitHub } from './feedback-github.js';
import type { GitHubAppClient } from './auth/github.js';
import type { SqlDatabase } from './database.js';
import { createBeelineServer, type ServerOptions } from './server.js';
import { LiveHub } from './live.js';
import { notifyFeedbackRelease } from '../../../packages/scripts/feedback-release-notify.mjs';

const RELEASE = { version: 'v0.1.243', sha: '1'.repeat(40) };
const EARLIER = { version: 'v0.1.242', sha: '2'.repeat(40) };
const ERROR = 'daemon operation report failed (503: GitHub PR checks failed: HTTP 404: Not Found)';

/** GitHub as the release step reads it: pull request 7 is in RELEASE and nothing else. */
const pullRequests: FeedbackPullRequests = {
  merged: async () => true,
  publishedFixes: async (repository, release) => async (number) =>
    repository === REPOSITORY && number === 7 && release.sha === RELEASE.sha
      ? RELEASE.version : undefined,
};
const loop: FeedbackLoop = { config: CONFIG, pullRequests };

function serve(release: typeof RELEASE) {
  vi.stubEnv('BEELINE_RELEASE_VERSION', release.version);
  vi.stubEnv('BEELINE_RELEASE_SHA', release.sha);
}

async function shippedLines() {
  return (
    await rootFixture.database.query<{
      room_id: string;
      text: string;
      card_type: string;
      id: string;
    }>(
      `SELECT id,room_id,text,card_type FROM messages WHERE author_id=$1 AND card_type='feedback-shipped'
       ORDER BY room_id`,
      [SYSTEM_IDENTITY_ID],
    )
  ).rows;
}

async function notifiedAt(id: string) {
  return (
    await rootFixture.database.query<{ resolved_notified_at: Date | null }>(
      'SELECT resolved_notified_at FROM feedback_items WHERE id=$1',
      [id],
    )
  ).rows[0]!.resolved_notified_at;
}

describe('feedback fix shipped in a release', () => {
  const scope5 = fixtureScope5();
  afterEach(() => vi.unstubAllEnvs());

  async function fixedAgentReport() {
    const { itemId } = await report({
      summary: 'report fails on a missing PR',
      toolName: 'report',
      errorExcerpt: ERROR,
    });
    // A second agent hits the same error in another Room: one item, two reporters.
    await report(
      { summary: 'The report tool 404s', toolName: 'report', errorExcerpt: ERROR },
      CORNER,
      OUTSIDER,
    );
    const { actionItem } = await scope5.reported();
    await scope5.notify({ itemIds: [itemId, actionItem], notify: undefined });
    return { itemId, actionItem };
  }

  it('tells each reporting agent once, in the Room it reported from, after the release containing the fix', async () => {
    const { itemId, actionItem } = await fixedAgentReport();
    const commandsBefore = (await rootFixture.database.query('SELECT 1 FROM agent_commands'))
      .rowCount;

    await expect(notifyFeedbackShipped(rootFixture.database, loop, EARLIER)).resolves.toBe(0);
    expect(await shippedLines()).toEqual([]);
    expect(await notifiedAt(itemId)).toBeNull();

    await expect(notifyFeedbackShipped(rootFixture.database, loop, RELEASE)).resolves.toBe(2);
    const lines = await shippedLines();
    expect(
      lines
        .map(({ room_id, text }) => ({ room_id, text }))
        .sort((a, b) => b.room_id.localeCompare(a.room_id)),
    ).toEqual([
      {
        room_id: CORNER,
        text: `Fixed in ${RELEASE.version}: ${FIX_URL}`,
      },
      {
        room_id: ROOM,
        text: `Fixed in ${RELEASE.version}: ${FIX_URL}`,
      },
    ]);
    expect(await notifiedAt(itemId)).toBeTruthy();
    // The human report keeps its own explicit Fixed DM path.
    expect(await notifiedAt(actionItem)).toBeNull();
    // The notice wakes nobody.
    expect((await rootFixture.database.query('SELECT 1 FROM agent_commands')).rowCount).toBe(
      commandsBefore,
    );

    // A repeat or promoted delivery of the same release sends nothing again.
    await expect(notifyFeedbackShipped(rootFixture.database, loop, RELEASE)).resolves.toBe(0);
    expect(await shippedLines()).toHaveLength(2);
  });

  async function assess(value: unknown) {
    const turn = await triageTurn();
    const command = (
      await rootFixture.database.query<CommandRow>('SELECT * FROM agent_commands WHERE id=$1', [
        turn.requestId,
      ])
    ).rows[0]!;
    await rootFixture.database.transaction((db) => applyFeedbackDispositions(db, command, value));
  }

  it('reconciles a fix resolved after its containing release was published', async () => {
    const { itemId } = await report({ summary: 'late resolution' });
    serve(RELEASE);
    const turn = await triageTurn();
    const command = (
      await rootFixture.database.query<CommandRow>('SELECT * FROM agent_commands WHERE id=$1', [
        turn.requestId,
      ])
    ).rows[0]!;
    await notifyFeedbackFixed(
      rootFixture.database, loop, command, TRIAGE,
      { itemIds: [itemId], title: 'Private fix title', prUrl: FIX_URL },
    );
    await vi.waitFor(async () => expect(await shippedLines()).toHaveLength(1));
    expect(await shippedLines()).toEqual([
      expect.objectContaining({
        room_id: ROOM,
        text: `Fixed in ${RELEASE.version}: ${FIX_URL}`,
      }),
    ]);
    expect(await notifiedAt(itemId)).toBeTruthy();
  });

  it('defers release reads until the outer resolution transaction commits', async () => {
    const { itemId } = await report({ summary: 'deferred resolution' });
    const turn = await triageTurn();
    const command = (
      await rootFixture.database.query<CommandRow>('SELECT * FROM agent_commands WHERE id=$1', [
        turn.requestId,
      ])
    ).rows[0]!;
    const tasks: Parameters<AfterCommit>[0][] = [];
    const publishedFixes = vi.fn(pullRequests.publishedFixes);
    const feedback = { config: CONFIG, pullRequests: { ...pullRequests, publishedFixes } };
    serve(RELEASE);
    await rootFixture.database.transaction(async (db) => {
      await notifyFeedbackFixed(
        db,
        feedback,
        command,
        TRIAGE,
        { itemIds: [itemId], title: 'Private fix title', prUrl: FIX_URL },
        (task) => tasks.push(task),
      );
      expect(publishedFixes).not.toHaveBeenCalled();
      expect(tasks).toHaveLength(1);
    });
    await tasks[0]!(rootFixture.database);
    expect(publishedFixes).toHaveBeenCalledWith(REPOSITORY, RELEASE);
    expect(await shippedLines()).toEqual([
      expect.objectContaining({
        text: `Fixed in ${RELEASE.version}: ${FIX_URL}`,
      }),
    ]);
  });

  it.each([false, true])(
    'reconciles late duplicate evidence after handoff commit (prior agent: %s)',
    async (priorAgent) => {
      const { agentItem, actionItem } = await scope5.reported();
      if (priorAgent)
        await assess([
          {
            itemId: agentItem,
            disposition: 'duplicate',
            reference: actionItem,
            reason: 'Same cause',
          },
        ]);
      await scope5.notify({ itemIds: [actionItem], notify: undefined });
      await expect(notifyFeedbackShipped(rootFixture.database, loop, RELEASE)).resolves.toBe(priorAgent ? 1 : 0);
      serve(RELEASE);
      const lateItem = (await report({ summary: 'late separate report' }, CORNER, OUTSIDER)).itemId;
      const turn = await triageTurn();
      const command = (
        await rootFixture.database.query<CommandRow>('SELECT * FROM agent_commands WHERE id=$1', [
          turn.requestId,
        ])
      ).rows[0]!;
      await saveWorkflow(rootFixture.database, command, { contract: FEEDBACK_TRIAGE_CONTRACT });
      const { runId } = await startWorkflow(rootFixture.database, command, {
        name: 'feedback-triage',
        roleBindings: { triager: TRIAGE },
      });
      await handoff(rootFixture.database, command, {
        runId,
        outcome: 'notified',
        contents: { fixedPullRequests: [], skipReason: 'none', unnotifiedPullRequests: [] },
      });
      await handoff(rootFixture.database, command, {
        runId,
        attempt: 1,
        outcome: 'checked',
        contents: { signalChecks: [] },
      });
      const tasks: Parameters<AfterCommit>[0][] = [];
      const input = {
        runId,
        attempt: 2,
        outcome: 'ranked',
        contents: {
          problems: [],
          dispositions: [
            {
              itemId: lateItem,
              disposition: 'duplicate',
              reference: actionItem,
              reason: 'Private duplicate assessment',
            },
          ],
        },
      };
      await rootFixture.database.transaction(async (db) => {
        await handoff(db, command, input, loop, (task) => tasks.push(task));
        expect(tasks).toHaveLength(1);
      });
      expect(await shippedLines()).toHaveLength(priorAgent ? 1 : 0);
      await tasks[0]!(rootFixture.database);
      const lines = await shippedLines();
      expect(lines).toHaveLength(priorAgent ? 2 : 1);
      expect(lines).toContainEqual(
        expect.objectContaining({
          room_id: CORNER,
          text: `Fixed in ${RELEASE.version}: ${FIX_URL}`,
        }),
      );
      expect(await notifiedAt(actionItem)).toBeNull();
      await handoff(rootFixture.database, command, input, loop, (task) => tasks.push(task));
      expect(tasks).toHaveLength(1);
      await expect(notifyFeedbackShipped(rootFixture.database, loop, RELEASE)).resolves.toBe(0);
    },
  );

  it.each([false, true])(
    'keeps merged agent and human notices independent (human first: %s)',
    async (humanFirst) => {
      const { agentItem, actionItem } = await scope5.reported();
      await assess([
        {
          itemId: agentItem,
          disposition: 'duplicate',
          reference: actionItem,
          reason: 'Same cause',
        },
      ]);
      await scope5.notify({ itemIds: [actionItem], notify: undefined });
      await assess([
        { itemId: actionItem, disposition: 'fixed', reason: 'Private workspace assessment' },
      ]);
      if (humanFirst) await scope5.notify({ itemIds: [actionItem] });
      await expect(notifyFeedbackShipped(rootFixture.database, loop, RELEASE)).resolves.toBe(1);
      expect(await shippedLines()).toEqual([
        expect.objectContaining({
          room_id: ROOM,
          text: `Fixed in ${RELEASE.version}: ${FIX_URL}`,
        }),
      ]);
      expect(Boolean(await notifiedAt(actionItem))).toBe(humanFirst);
      await expect(notifyFeedbackShipped(rootFixture.database, loop, RELEASE)).resolves.toBe(0);
      await scope5.notify({ itemIds: [actionItem] });
      expect(await scope5.fixedDms()).toHaveLength(1);
      expect(await notifiedAt(actionItem)).toBeTruthy();
      expect(await shippedLines()).toHaveLength(1);
    },
  );

  it('chooses the latest report timestamp across items and out-of-order merged occurrences', async () => {
    const first = (await report({ summary: 'first problem' })).itemId;
    const second = (await report({ summary: 'second problem' }, CORNER)).itemId;
    const duplicate = (await report({ summary: 'legacy duplicate' }, CORNER)).itemId;
    await rootFixture.database.query(`UPDATE feedback_items SET created_at=$2 WHERE id=$1`, [
      first,
      '2026-01-01T01:00:00Z',
    ]);
    await rootFixture.database.query(`UPDATE feedback_items SET created_at=$2 WHERE id=$1`, [
      second,
      '2026-01-01T02:00:00Z',
    ]);
    await rootFixture.database.query(`UPDATE feedback_items SET created_at=$2 WHERE id=$1`, [
      duplicate,
      '2026-01-01T03:00:00Z',
    ]);
    await rootFixture.database.query(
      `UPDATE feedback_items SET occurrences=$2::jsonb WHERE id=$1`,
      [
        first,
        JSON.stringify([{ agentId: AGENT, roomId: ROOM, createdAt: '2026-01-01T05:00:00Z' }]),
      ],
    );
    await assess([
      { itemId: duplicate, disposition: 'duplicate', reference: first, reason: 'Same cause' },
    ]);
    await scope5.notify({ itemIds: [first, second], notify: undefined });
    await expect(notifyFeedbackShipped(rootFixture.database, loop, RELEASE)).resolves.toBe(1);
    expect(await shippedLines()).toEqual([expect.objectContaining({ room_id: ROOM })]);
  });

  it('leaves the fix pending when GitHub cannot be read, for the next release to retry', async () => {
    const { itemId } = await fixedAgentReport();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const failing: FeedbackLoop = {
      config: CONFIG,
      pullRequests: {
        ...pullRequests,
        publishedFixes: async () => async () => {
          throw new Error('GitHub unavailable');
        },
      },
    };
    await expect(notifyFeedbackShipped(rootFixture.database, failing, RELEASE)).resolves.toBe(0);
    expect(error).toHaveBeenCalled();
    error.mockRestore();
    expect(await notifiedAt(itemId)).toBeNull();
    await expect(notifyFeedbackShipped(rootFixture.database, loop, RELEASE)).resolves.toBe(2);
  });

  it('keeps the fix pending when the delivered helper release never publishes (shipped-8dec)', async () => {
    const { itemId } = await fixedAgentReport();
    const publishedFixes = vi.fn(pullRequests.publishedFixes);
    const notifier = new ReleaseNotifier(rootFixture.database, {
      feedback: { ...loop, pullRequests: { ...pullRequests, publishedFixes } },
    });
    await expect(
      notifier.notifyReleaseDelivered({ ...RELEASE, changelogUrl: 'https://example.test/243' }),
    ).resolves.toEqual({ notified: 0, skipped: 0 });
    expect(publishedFixes).not.toHaveBeenCalled();
    expect(await shippedLines()).toEqual([]);
    expect(await notifiedAt(itemId)).toBeNull();
  });

  it('sends after the published SHA is serving, names the first publication and is safe to retry', async () => {
    const { itemId } = await fixedAgentReport();
    const mergeSha = '3'.repeat(40);
    const draft = { tag_name: 'v0.1.241', id: 1, draft: true, published_at: null };
    const first = { tag_name: EARLIER.version, id: 4, draft: false, published_at: '2026-01-02T00:00:00Z' };
    const publishedLater = { tag_name: 'v0.1.242-rc.1', id: 3, draft: false, published_at: '2026-01-02T01:00:00Z' };
    const withoutFix = { tag_name: 'v0.1.240', id: 2, draft: false, published_at: '2026-01-01T00:00:00Z' };
    const current = { tag_name: RELEASE.version, id: 5, draft: true, published_at: null as string | null };
    const githubRead = vi.fn(async (_token: string, _repository: string, path: string) => {
      if (path === 'releases?per_page=100&page=1') return [current, draft, publishedLater, first, withoutFix];
      if (path === `commits/refs%2Ftags%2F${RELEASE.version}`) return { sha: RELEASE.sha };
      if (path === `compare/${mergeSha}...${RELEASE.sha}?per_page=1`) return { status: 'ahead' };
      if (path === `compare/${mergeSha}...refs%2Ftags%2F${withoutFix.tag_name}?per_page=1`)
        return { status: 'behind' };
      if ([EARLIER.version, publishedLater.tag_name].some(
        (version) => path === `compare/${mergeSha}...refs%2Ftags%2F${version}?per_page=1`,
      ))
        return { status: 'ahead' };
      throw new Error(`Unexpected GitHub request ${path}`);
    });
    const github = new FeedbackGitHub({
      query: async () => ({ rows: [{ installation_id: '1', repository_id: '2', full_name: REPOSITORY }] }),
    } as unknown as SqlDatabase, {
      installationToken: async () => ({ token: 'read' }),
      readPullRequest: async () => ({ merged: true, mergeCommitSha: mergeSha }),
      readRepositoryJson: githubRead,
    } as unknown as GitHubAppClient);
    const releaseNotify = new ReleaseNotifier(rootFixture.database, {
      secret: 'test-release',
      feedback: { config: CONFIG, pullRequests: github },
    });
    const server = createBeelineServer({
      database: rootFixture.database,
      auth: {} as ServerOptions['auth'],
      phone: {} as ServerOptions['phone'],
      daemon: {} as ServerOptions['daemon'],
      live: new LiveHub(),
      mediaMaximumBytes: 1,
      releaseNotify,
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const publish = (secret = 'test-release') => fetch(`${origin}/v1/releases/feedback-shipped`, {
      method: 'POST',
      headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
      body: JSON.stringify(RELEASE),
    });
    try {
      serve({ ...RELEASE, sha: EARLIER.sha });
      expect((await publish('wrong')).status).toBe(403);
      expect((await publish()).status).toBe(409);
      expect(githubRead).not.toHaveBeenCalled();

      serve(RELEASE);
      await expect((await publish()).json()).resolves.toEqual({ notified: 0 });
      expect(await shippedLines()).toEqual([]);
      expect(await notifiedAt(itemId)).toBeNull();

      current.draft = false;
      current.published_at = '2026-01-03T00:00:00Z';
      await notifyFeedbackRelease({
        ...RELEASE,
        secret: 'test-release',
        fetchImpl: (url: string, options: RequestInit) =>
          fetch(new URL(new URL(url).pathname, origin), options),
      });
      expect(await shippedLines()).toMatchObject([
        { room_id: ROOM, text: `Fixed in ${EARLIER.version}: ${FIX_URL}` },
        { room_id: CORNER, text: `Fixed in ${EARLIER.version}: ${FIX_URL}` },
      ]);
      expect(await notifiedAt(itemId)).toBeTruthy();
      await expect((await publish()).json()).resolves.toEqual({ notified: 0 });
      expect(await shippedLines()).toHaveLength(2);
    } finally {
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  });
});
