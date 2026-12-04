import { describe, expect, it } from 'vitest';
import {
  transitionCorner,
  type CornerMachine,
  type CornerMachineFacts,
  type CornerEvent,
} from './corner-lifecycle.js';

const head = 'a'.repeat(40);
const pr = {
  number: 7,
  headSha: head,
  url: 'https://github.com/o/r/pull/7',
  title: 'Change',
  targetBranch: 'main',
};
const idle: CornerMachine = { state: 'idle' };
const facts: CornerMachineFacts = { archived: false, turnRunning: false };
const green: CornerMachineFacts = {
  ...facts,
  headSha: head,
  implementerId: 'worker',
  reviewerConfigured: true,
  lifecycle: { lifecycle: 'in-review', checks: 'passing', pr },
};
/** A push's reset rollup: nothing has been read for the head yet. */
const unread = { status: 'unknown', total: 0, failing: [], checks: [], updatedAt: 1 } as const;
const observe: CornerEvent = { kind: 'reconcile' };
const run = (f: CornerMachineFacts, event: CornerEvent = observe, current: CornerMachine = idle) =>
  transitionCorner(current, { facts: f, event });

describe('corner transition table', () => {
  it.each([
    ['scratch open', facts, { kind: 'open' }, 'idle', undefined],
    ['worker executing', { ...facts, turnRunning: true }, observe, 'working', undefined],
    ['worker ends without PR', { ...facts, idleSince: '1', idleEligible: true }, observe, 'idle', undefined],
    ['pushed branch without a PR rests idle', { ...facts, headSha: head, idleSince: '1', idleEligible: true, lifecycle: { lifecycle: 'working', checks: 'unknown', checksSummary: unread } }, observe, 'idle', undefined],
    ['opened PR before its first check read', { ...facts, headSha: head, lifecycle: { lifecycle: 'in-review', checks: 'unknown', pr, checksSummary: unread } }, observe, 'review', undefined],
    ['push after handoff', { ...green, lifecycle: { ...green.lifecycle!, checks: 'pending' } }, { kind: 'push', headSha: head, contents: {} }, 'review', undefined],
    ['first failing job', { ...green, lifecycle: { ...green.lifecycle!, checks: 'failing' }, checkSourceId: 'red' }, { kind: 'checks', result: 'failing', sourceMessageId: 'red' }, 'working', 'checks-failed'],
    ['all green', green, observe, 'review', 'review'],
    ['peer activity retains Working but permits review', { ...green, turnRunning: true, implementerActive: false }, observe, 'working', 'review'],
    ['implementer activity holds review', { ...green, turnRunning: true, implementerActive: true }, observe, 'working', undefined],
    ['corner/Room reviewer already running', { ...green, reviewerActive: true }, observe, 'review', undefined],
    ['reviewer processing only a check notice', { ...green, reviewerActive: true, reviewRequestActive: false }, observe, 'review', 'review'],
    ['reviewer has an actual review request', { ...green, reviewerActive: true, reviewRequestActive: true }, observe, 'review', undefined],
    ['review requests changes', { ...green, reviewEnded: { id: 'review', findings: 'FAIL: missing test' } }, observe, 'working', 'review-findings'],
    ['review ends without a verdict', { ...green, reviewRequests: 1, reviewEnded: { id: 'review' } }, observe, 'idle', undefined],
    ['findings without an implementer cannot hand back', { ...green, implementerId: undefined, reviewRequests: 1, reviewEnded: { id: 'review', findings: 'FAIL: missing test' } }, observe, 'idle', undefined],
    ['no reviewer needs no approval', { ...green, reviewerConfigured: false, reviewerRequired: false }, observe, 'idle', undefined],
    ['green without reviewer lands', { ...green, reviewerConfigured: false, reviewerRequired: false }, { kind: 'checks', result: 'passing' }, 'idle', 'land'],
    ['an open implementer block does not gate landing', { ...green, approved: true, turnRunning:true, blocker:{reason:'question',itemId:'block'} }, {kind:'approval',headSha:head,by:'reviewer'}, 'working', 'land'],
    ['green event continues landing', { ...green, approved: true }, { kind: 'checks', result: 'passing' }, 'idle', 'land'],
    ['reconcile never initiates landing', { ...green, approved: true }, observe, 'idle', undefined],
    ['approval lands while reviewer is active', { ...green, approved: true, reviewerActive: true }, { kind: 'approval', headSha: head, by: 'reviewer' }, 'review', 'land'],
    ['landing refusal', green, { kind: 'merge-refused', pullRequest: 7, headSha: head, reason: 'base moved' }, 'working', 'merge-refused'],
    ['confirmed merge', green, { kind: 'merged', contents: {} }, 'archived', undefined],
    ['authorized close', facts, { kind: 'closed' }, 'archived', undefined],
  ] as const)('%s', (_label, f, event, state, wake) => {
    const result = run(f, event);
    expect(result.state.state).toBe(state);
    if (wake) expect(result.wakes.map((effect) => effect.kind)).toContain(wake);
    else expect(result.wakes).toEqual([]);
  });
  it('opens assigned work once with its original command provenance', () => {
    const event: CornerEvent = {
      kind: 'open',
      command: {
        roomId: 'corner',
        agentId: 'worker',
        sourceMessageId: null,
        reason: 'corner_objective',
      },
    };
    const first = run(facts, event);
    expect(first.wakes.map((wake) => wake.kind)).toEqual(['open']);
    expect(
      run(facts, event, { state: 'working', effects: first.wakes.map((w) => w.key) }).wakes,
    ).toEqual([]);
  });
  it.each(['question', 'approve', 'connect'] as const)(
    'an explicit %s wait yields to work, CI and review, and returns when they end',
    (reason) => {
      const result = run({
        ...green,
        turnRunning: true,
        reviewerActive: true,
        lifecycle: { ...green.lifecycle!, checks: 'pending' },
        blocker: { reason, itemId: 'ask' },
      });
      expect(result.state.state).toBe('working');
      expect(result.notifications).toEqual([]);
      const ended = run({
        ...green, reviewerActive: true, turnRunning: false,
        lifecycle: { ...green.lifecycle!, checks: 'pending' },
        blocker: { reason, itemId: 'ask' },
      }, observe, result.state);
      expect(ended.state.state).toBe('review');
      expect(ended.notifications).toEqual([]);
      const settled = run({ ...green, reviewRequests: 1, reviewEnded: { id: 'review' }, blocker: { reason, itemId: 'ask' } }, observe, ended.state);
      expect(settled.state.state).toBe('waiting');
      expect(settled.notifications.map((n) => n.kind)).toEqual(['waiting']);
      expect(run({ ...facts, turnRunning: true }, observe, result.state).state.state).toBe(
        'working',
      );
    },
  );
  it('screenshot: a stale block with an open PR and the reviewer running is review, named for the reviewer', () => {
    const result = run({ ...green, reviewerActive: true, reviewRequestActive: true, reviewerId: 'speedy',
      blocker: { reason: 'question', itemId: 'stale-block' } });
    expect(result.state).toMatchObject({ state: 'review', agent: 'speedy' });
    expect(result.notifications).toEqual([]);
    expect(run({ ...green, reviewerActive: true, reviewerId: 'speedy', turnRunning: true,
      blocker: { reason: 'question', itemId: 'stale-block' } }).state).toMatchObject({ state: 'working', agent: 'worker' });
  });
  it('counts wakes planned in the same step, so they never read idle or spend the idle notice', () => {
    const resting = { ...green, idleEligible: true, idleSince: '9', reviewerId: 'speedy' };
    const review = run(resting);
    expect(review.wakes.map((w) => w.kind)).toEqual(['review']);
    expect(review.state).toMatchObject({ state: 'review', agent: 'speedy' });
    const red = run({ ...resting, lifecycle: { ...green.lifecycle!, checks: 'failing' }, checkSourceId: 'red' },
      { kind: 'checks', result: 'failing', sourceMessageId: 'red' });
    expect(red.state).toMatchObject({ state: 'working', agent: 'worker' });
    for (const planned of [review, red]) expect(planned.notifications).toEqual([]);
  });
  it('a green head whose reviewer is its implementer hands back, then rests idle once', () => {
    const self = { ...green, reviewerConfigured: false, idleEligible: true, idleSince: '3' };
    expect(run(self).wakes.map((w) => w.kind)).toEqual(['review-gap']);
    expect(run(self).state.state).toBe('working');
    const after = run(self, observe, { state: 'working', headSha: head, pullRequest: 7, effects: [`review-gap:${head}`] });
    expect(after.state.state).toBe('idle');
    expect(after.notifications).toEqual([{ kind: 'idle', key: 'idle:3' }]);
  });
  it('does not let a merge hold stop implementing', () => {
    expect(
      run({
        ...facts,
        turnRunning: true,
        blocker: { reason: 'approve', itemId: 'hold' },
      }).state.state,
    ).toBe('working');
  });
  it('notifies the commander for one idle episode', () => {
    const f = { ...facts, idleEligible: true, idleSince: '123.456' };
    const first = run(f);
    expect(first.notifications).toEqual([{ kind: 'idle', key: 'idle:123.456' }]);
    expect(run(f, observe, { ...first.state, effects: ['idle:123.456'] }).notifications).toEqual(
      [],
    );
  });
  it('retains idle budget receipts across PR target changes', () => {
    const f = { ...facts, idleEligible: true, idleSince: 'person-epoch:0', headSha: 'new-head' };
    expect(run(f, observe, { state: 'idle', headSha: 'old-head', effects: ['idle:person-epoch:0'] }).notifications)
      .toEqual([]);
  });
  it('hands back findings once per review', () => {
    const f = { ...green, reviewRequests: 1, reviewEnded: { id: 'review', findings: 'FAIL: attach evidence' } };
    const first = run(f);
    expect(first.wakes).toHaveLength(1);
    expect(run(f, observe, { ...first.state, effects: [first.wakes[0]!.key] }).wakes).toEqual([]);
  });
  it('repairs a lost failed-check wake without repeating a retained command', () => {
    const red = { ...green, lifecycle: { ...green.lifecycle!, checks: 'failing' as const }, checkSourceId: 'red' };
    const first = run(red);
    const delivered = { ...first.state, effects: [first.wakes[0]!.key] };
    expect(run(red, observe, delivered).wakes).toEqual([]);
    expect(run({ ...red, lostEffects: delivered.effects }, observe, delivered).wakes.map(wake => wake.kind))
      .toEqual(['checks-failed']);
  });
  it('rejects old-head and duplicate check deliveries', () => {
    expect(
      run(green, { kind: 'checks', result: 'failing', sourceMessageId: 'old' }).suppression,
    ).toBe('stale check event');
    expect(
      run(
        { ...green, checkSourceId: 'stale' },
        { kind: 'checks', result: 'passing', sourceMessageId: 'old' },
      ).suppression,
    ).toBe('stale check event');
  });
  it('keeps archived terminal and discards old-head receipts on a new head', () => {
    expect(run(green, observe, { state: 'archived' }).state.state).toBe('archived');
    const old: CornerMachine = {
      state: 'working',
      headSha: 'old',
      effects: [`review-gap:${head}`],
    };
    expect(run({ ...green, reviewerConfigured: false }, observe, old).wakes[0]?.kind).toBe(
      'review-gap',
    );
  });
  it('retains a green handoff through implementer activity until a real pending request fulfills it', () => {
    const repaired = { ...green, reviewRequests: 1, reviewEnded: { id: 'old', findings: 'FAIL: evidence' } };
    const receipt = `review-failed:${head}:old`;
    const busy = run({ ...repaired, turnRunning: true, implementerActive: true },
      { kind: 'checks', result: 'passing', sourceMessageId: 'green' },
      { state: 'working', headSha: head, pullRequest: 7, effects: [receipt] });
    expect(busy.wakes).toEqual([]);
    expect(busy.state.reviewDue).toBe(true);
    const released = run({ ...repaired, implementerActive: false }, observe, busy.state);
    expect(released.wakes.map(wake => wake.kind)).toEqual(['review']);
    expect(released.state.reviewDue).toBe(true);
    const delivered = run({ ...repaired, reviewRequestActive: true, reviewerActive: true }, observe, released.state);
    expect(delivered.wakes).toEqual([]);
    expect(delivered.state.reviewDue).toBeUndefined();
  });

  it('discards an owed green handoff when the head or pull request changes', () => {
    const owed: CornerMachine = { state: 'working', headSha: head, pullRequest: 7, reviewDue: true };
    for (const target of [{ ...pr, headSha: 'b'.repeat(40) }, { ...pr, number: 8 }]) {
      const next = run({ ...green, headSha: target.headSha, lifecycle: { ...green.lifecycle!, pr: target },
        reviewRequests: 1, reviewEnded: { id: 'prior', findings: 'FAIL: already handed back', delivered: true } }, observe, owed);
      expect(next.state.reviewDue).toBeUndefined();
      expect(next.wakes).toEqual([]);
    }
  });

  it('dispatches an owed green handoff after two reviews ended without a verdict', () => {
    const ended = run({ ...green, reviewRequests: 2, reviewEnded: { id: 'second' } }, observe,
      { state: 'working', headSha: head, pullRequest: 7, reviewDue: true });
    expect(ended.wakes.map(wake => wake.kind)).toEqual(['review']);
  });

  it('suppresses automatic checks-failed, review, review-findings, review-gap, land, merge-refused and merge-conflict wakes while in backlog', () => {
    const parked: CornerMachine = { state: 'idle', reason: 'backlog', backlog: true, headSha: head, pullRequest: 7 };
    expect(run({ ...green, lifecycle: { ...green.lifecycle!, checks: 'failing' }, checkSourceId: 'red-1' },
      { kind: 'checks', result: 'failing', sourceMessageId: 'red-1' }, parked).wakes).toEqual([]);
    expect(run(green, { kind: 'checks', result: 'passing', sourceMessageId: 'green-1' }, parked).wakes).toEqual([]);
    expect(run({ ...green, reviewerConfigured: false }, observe, parked).wakes).toEqual([]);
    expect(run({ ...green, implementerId: 'worker', reviewEnded: { id: 'rev-1', findings: 'FAIL: fix tests', delivered: false } },
      observe, parked).wakes).toEqual([]);
    expect(run({ ...green, approved: true }, { kind: 'approval', headSha: head }, parked).wakes).toEqual([]);
    expect(run({ ...green, lifecycle: { ...green.lifecycle!, pr: { ...pr, mergeability: 'dirty' } } },
      { kind: 'merge-conflict', sourceMessageId: 'conflict-1' }, parked).wakes).toEqual([]);
    expect(run(green, { kind: 'merge-refused', pullRequest: 7, headSha: head, reason: 'removed from queue' }, parked).wakes).toEqual([]);
  });

  it('clears backlog when work starts or brief is revised on a parked thread so it does not bounce back to backlog', () => {
    const parked: CornerMachine = { state: 'idle', reason: 'backlog', backlog: true, headSha: head, pullRequest: 7 };
    const started = run({ ...green, turnRunning: true }, observe, parked).state;
    expect(started.state).toBe('working');
    expect(started.backlog).toBeUndefined();
    const ended = run({ ...green, turnRunning: false, lifecycle: undefined }, observe, started).state;
    expect(ended.state).toBe('idle');
    expect(ended.reason).toBeUndefined();
    expect(ended.backlog).toBeUndefined();
  });

  it('persists resume effect keys even when leaving backlog without a wake command', () => {
    const parked: CornerMachine = { state: 'idle', reason: 'backlog', backlog: true };
    const resumed = run({ archived: false, turnRunning: false }, { kind: 'backlog', backlog: false, openKey: 'k1:agent:req' }, parked);
    expect(resumed.wakes).toEqual([]);
    expect(resumed.state.backlog).toBeUndefined();
    expect(resumed.state.effects).toContain('resume:k1:agent:req');
    // Resume keys survive later target changes.
    const later = run(green, observe, resumed.state).state;
    expect(later.effects).toContain('resume:k1:agent:req');
  });

});
