import { describe, expect, it } from 'vitest';
import { offscreenMessageFits, projectSidebarPreview, readSidebarPreview } from './sidebar-preview.js';
const author = { pubkey: 'a'.repeat(64), kind: 'agent' as const, name: 'Agent' };
const message = { id: 'b'.repeat(64), createdAt: 1, author, presentation: 'message' as const,
  text: 'B'.repeat(128 * 1024) + '@viewer', mentionPubkeys: ['viewer'] };
describe('sidebar preview boundary', () => {
  it('bounds the message and deletion replacement independently, retaining resolved mentions', () => {
    const full = { type: 'message-delta' as const, roomId: 'room', message,
      deckPreview: { ...message, mentionsViewer: true as const } };
    const preview = projectSidebarPreview(full, 'viewer');
    expect(preview.preview.text).toHaveLength(240);
    expect(preview.preview.mentionsViewer).toBe(true);
    expect(preview.deckPreview?.text).toHaveLength(240);
    expect(readSidebarPreview(preview)).toEqual(preview);
    expect(full.message.text.length).toBeGreaterThan(128 * 1024);
    expect(preview).not.toHaveProperty('message');
  });
  it('rejects malformed or oversized previews rather than promoting them to full messages', () => {
    const preview = projectSidebarPreview({ type: 'message-delta', roomId: 'room', message }, 'viewer');
    expect(readSidebarPreview({ ...preview, preview: { ...preview.preview, text: 'X'.repeat(241) } })).toBeNull();
    expect(readSidebarPreview({ ...preview, preview: { ...preview.preview, author: { ...author, pubkey: 123 } } })).toBeNull();
    expect(readSidebarPreview({ ...preview, deckPreview: { ...preview.preview, createdAt: null } })).toBeNull();
    expect(readSidebarPreview({ ...preview, extra: 'X'.repeat(8193) })).toBeNull();
  });

  it('carries unread and hidden-status decisions through oversized sidebar previews', () => {
    const oversized = 'X'.repeat(3000);
    const agentCommandDelta = {
      type: 'message-delta' as const,
      roomId: 'room',
      message: {
        ...message,
        text: oversized,
        presentation: 'card' as const,
        agentCommand: { kind: 'order' as const, recipient: { id: author.pubkey, name: 'Agent', kind: 'agent' as const }, text: oversized },
      },
    };
    expect(offscreenMessageFits(agentCommandDelta)).toBe(false);
    const agentPreview = projectSidebarPreview(agentCommandDelta, 'viewer');
    expect(agentPreview.preview.countsAsUnread).toBe(false);
    expect(agentPreview.preview.hidden).toBeUndefined();
    expect(readSidebarPreview(agentPreview)).toEqual(agentPreview);

    const hiddenStatusDelta = {
      type: 'message-delta' as const,
      roomId: 'room',
      message: {
        ...message,
        text: oversized,
        presentation: 'card' as const,
        systemEvent: { kind: 'squire-approval-decided' as const, subject: { kind: 'system' as const, name: 'Squire' }, verb: 'was allowed' },
      },
    };
    expect(offscreenMessageFits(hiddenStatusDelta)).toBe(false);
    const hiddenPreview = projectSidebarPreview(hiddenStatusDelta, 'viewer');
    expect(hiddenPreview.preview.hidden).toBe(true);
    expect(hiddenPreview.preview.countsAsUnread).toBe(false);
    expect(readSidebarPreview(hiddenPreview)).toEqual(hiddenPreview);

    expect(readSidebarPreview({ ...agentPreview, preview: { ...agentPreview.preview, countsAsUnread: 'no' } })).toBeNull();
    expect(readSidebarPreview({ ...hiddenPreview, preview: { ...hiddenPreview.preview, hidden: false } })).toBeNull();
  });

  it('preserves millisecond timestamps on preview and deckPreview', () => {
    const withMs = { ...message, createdAt: 10, createdAtMs: 10_250 };
    const replacement = { ...message, id: 'c'.repeat(64), createdAt: 10, createdAtMs: 10_100 };
    const preview = projectSidebarPreview({ type: 'message-delta', roomId: 'room', message: withMs, deckPreview: replacement }, 'viewer');
    expect(preview.preview.createdAtMs).toBe(10_250);
    expect(preview.deckPreview?.createdAtMs).toBe(10_100);
    expect(readSidebarPreview(preview)).toEqual(preview);
    expect(readSidebarPreview({ ...preview, preview: { ...preview.preview, createdAtMs: '10250' } })).toBeNull();
  });
});

it('bounds complete offscreen deltas by UTF-8 bytes including metadata', () => {
  const delta = { type: 'message-delta' as const, roomId: 'room', message: { ...message, text: '' } };
  const overhead = new TextEncoder().encode(JSON.stringify(delta)).byteLength;
  delta.message.text = 'x'.repeat(2048 - overhead);
  expect(offscreenMessageFits(delta)).toBe(true);
  delta.message.text += 'x';
  expect(offscreenMessageFits(delta)).toBe(false);
  delta.message.text = '界'.repeat(700);
  expect(offscreenMessageFits(delta)).toBe(false);
});
