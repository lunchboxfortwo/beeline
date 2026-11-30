import { describe, expect, it } from 'vitest';
import { summarizeJitterFrames } from './chat-jitter-analyzer.mjs';

const input = { nodeId: 1, focused: true, length: 24 };
const scroll = { height: 1400, visibleRows: 12, bottomGap: 0 };
const composer = { height: 48 };
const base = { input, scroll, composer, tailGap: 8, translateY: 0, transcriptGap: 0 };
const tall = { height: 84 };
const empty = { ...input, length: 0 };
const frames = (...states) =>
  states.map((state, index) => ({ ...base, ...state, index, tMs: index * 17 }));
const result = (scenario, ...states) =>
  summarizeJitterFrames(scenario, frames(...states), { singleLineHeight: composer.height });

describe('summarizeJitterFrames', () => {
  it('detects remount and even a focus drop that lasts only one frame', () => {
    const sample = result(
      'E1',
      {},
      { input: { ...empty, nodeId: 2, focused: false } },
      { input: { ...empty, nodeId: 2 } },
    );
    expect(sample.anomalies.map(({ kind, frame }) => [kind, frame])).toEqual([
      ['input-remount', 1],
      ['focus-drop', 1],
    ]);
    expect(result('E1', {}, { input: empty }).anomalies).toEqual([]);
  });

  it('detects a textarea disappearing even if the next one mounts focused', () => {
    const sample = result('E2', {}, { input: null }, { input: { ...empty, nodeId: 2 } });
    expect(sample.counts).toEqual({ 'focus-drop': 1, 'input-remount': 1 });
  });

  it('tells stuck and delayed shrink apart from a one-frame collapse', () => {
    const before = { composer: tall };
    const cleared = { input: empty, composer: tall };
    expect(result('C2', before, cleared, cleared).counts).toEqual({ 'stuck-tall-composer': 1 });
    const late = result('E2', before, cleared, cleared, cleared, { input: empty });
    expect(late.metrics.collapseMs).toBe(51);
    expect(late.counts).toEqual({ 'delayed-composer-collapse': 1 });
    const clean = result('C2', before, cleared, { input: empty });
    expect(clean.metrics.collapseMs).toBe(17);
    expect(clean.anomalies).toEqual([]);
  });

  it('detects a stuck-tall composer when a nonempty single line remains', () => {
    const before = { composer: tall };
    const shortened = { input: { ...input, length: 9 }, composer: tall };
    const stuck = result('C2', before, shortened, shortened);
    expect(stuck.counts).toEqual({ 'stuck-tall-composer': 1 });
    expect(stuck.metrics.collapseMs).toBeNull();
    const clean = result('C2', before, shortened, { ...shortened, composer });
    expect(clean.metrics.collapseMs).toBe(17);
    expect(clean.anomalies).toEqual([]);
  });

  it('detects header alpha, overlap, and row movement after return', () => {
    const bad = {
      onChatList: true,
      header: { alpha: 0 },
      headerRowOverlap: 15,
      chatRow: { top: 50 },
    };
    const translucent = { ...bad, header: { alpha: 0.5 }, headerRowOverlap: 0 };
    const good = { ...bad, header: { alpha: 1 }, headerRowOverlap: 0, chatRow: { top: 65 } };
    expect(result('B1', { ...bad, onChatList: false }, bad, translucent, good).counts).toEqual({
      'transparent-header': 1,
      'header-row-overlap': 1,
      'translucent-header': 1,
      'chat-list-row-jump': 1,
    });
    expect(result('B2', { ...bad, onChatList: false }, good, good).anomalies).toEqual([]);
  });

  it('tracks desktop Chats row movement after Back if the first Chat opens immediately', () => {
    const before = { onChatList: false, chatListBackCount: 1, chatRow: { top: 60 } };
    const returned = { ...before, chatListBackCount: 2 };
    const moved = { ...returned, chatRow: { top: 74 } };
    expect(result('B2', before, returned, moved).counts).toEqual({ 'chat-list-row-jump': 1 });
  });

  it('detects a cold-open top flash after rows first paint', () => {
    const loading = { scroll: { ...scroll, visibleRows: 0, bottomGap: 400 } };
    const flash = { scroll: { ...scroll, bottomGap: 400 } };
    expect(result('A1', loading, flash, {}).anomalies).toMatchObject([
      { kind: 'open-off-bottom', frame: 1, bottomGap: 400 },
    ]);
    expect(result('A1', loading, {}).anomalies).toEqual([]);
  });

  it('detects a clipped or unpinned tail while a pinned composer grows', () => {
    expect(
      result(
        'C1',
        {},
        { composer: tall, tailGap: -6 },
        { composer: tall, scroll: { ...scroll, bottomGap: 24 } },
      ).counts,
    ).toEqual({ 'composer-growth-clip': 2 });
    expect(result('C1', {}, { composer: tall }).anomalies).toEqual([]);
    expect(
      result('C1', { scroll: { ...scroll, bottomGap: 200 } }, { composer: tall }).anomalies,
    ).toEqual([]);
  });

  it('detects transient composer translation and a change in transcript clearance', () => {
    expect(result('E2', {}, { translateY: 9, transcriptGap: 14 }, {}).counts).toEqual({
      'composer-translate-y-shift': 1,
      'transcript-gap-shift': 1,
    });
    expect(result('D1', {}, { translateY: 0.25, transcriptGap: 1 }).anomalies).toEqual([]);
  });

  it('detects a single off-bottom frame on arrival and records the re-pin latency', () => {
    const arrival = { messagePresent: true, scroll: { ...scroll, height: 1440, bottomGap: 40 } };
    const settled = { messagePresent: true, scroll: { ...scroll, height: 1440 } };
    const lag = result('F1', {}, arrival, settled);
    expect(lag.counts).toEqual({ 'scroll-repin-lag': 1 });
    expect(lag.metrics.rePinFrames).toBe(1);
    expect(
      result('F1', {}, { ...arrival, messagePresent: false }, settled).metrics.rePinFrames,
    ).toBe(1);
    expect(result('F1', {}, arrival).metrics.rePinFrames).toBeNull();
    expect(result('F1', {}, settled).anomalies).toEqual([]);
  });

  it('tracks a reader’s same message through arrival in history', () => {
    const before = { anchor: { top: 100 } };
    const arrival = { messagePresent: true, anchor: { top: 160 } };
    expect(result('F2', before, arrival, { ...arrival, anchor: null }).counts).toEqual({
      'reading-anchor-shift': 2,
    });
    expect(
      result(
        'F2',
        before,
        { ...arrival, messagePresent: false },
        { ...before, messagePresent: true },
      ).counts,
    ).toEqual({ 'reading-anchor-shift': 1 });
    expect(result('F2', before, { ...before, messagePresent: true }).anomalies).toEqual([]);
  });
});
