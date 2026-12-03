import assert from 'node:assert/strict';
import test from 'node:test';
import { summarize } from './analyze.mjs';

const base = { kind: 'route', name: '/beeline/chat/[channelId]', clockDomain: 'host',
  startMs: 0, paintMs: 12, endMs: 200, framesToResult: 1,
  frameCounts: { blank: 0, wrongRoom: 0, staleTail: 0, missingTarget: 0, disabledInput: 0 } };
test('a fast timestamp alone cannot pass a Room cohort', () => {
  const row = variant => summarize([{ ...base, variant, frameCounts: undefined }]).rows[0];
  for (const variant of ['cold', 'retained-focus', 'ram-hit', 'disk-only-hit', 'rapid-revisit'])
    assert.equal(row(variant).timingPass, false);
});
test('cold deadline is strict and warm counts include reads after paint', () => {
  const result = sample => summarize([{ ...base, ...sample }]).rows[0];
  assert.equal(result({variant: 'cold', paintMs: 150}).timingPass, false);
  assert.equal(result({variant: 'cold', paintMs: 149}).timingPass, true);
  assert.equal(result({variant: 'ram-hit', framesToResult: 2}).timingPass, false);
  assert.equal(result({variant: 'ram-hit', phone: [
    {operation: 'readRoom', startMs: 20, endMs: 25, complete: true},
  ]}).requestPass, false);
});

test('a native commit must match the armed target and visit window', async () => {
  const { findNativeArrival, nativeArrivalMoment } = await import('./room-arrivals.mjs');
  const mark = { ...base, probe: 'native-frame-commit-v2', case: 'ram-hit', needle: 'abc' };
  const stale = 'LATENCY_VISIBLE ' + JSON.stringify(mark);
  const fresh = 'LATENCY_VISIBLE ' + JSON.stringify({ ...mark, startMs: 100, paintMs: 112 });
  const log = [stale, fresh].join('\n');
  assert.equal(findNativeArrival(log, 'ram-hit', 'abc', 99), fresh);
  assert.equal(findNativeArrival(log, 'ram-hit', 'other', 99), '');
  assert.deepEqual(nativeArrivalMoment(fresh, 'ram-hit').frameCounts, base.frameCounts);
  assert.throws(() => nativeArrivalMoment(fresh.replace('commit-v2', 'commit-v1'), 'ram-hit'));
});
