import { controls, roomView, Harness, flushEffects } from './test-support-useRoomSurfaceSession.test-support.js';
import * as React from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { expect, it } from 'vitest';
import { MonolithRequestTimeoutError } from '@/auth/monolith-session';
import { PhoneSocketDisconnectedError } from '@/sync/transport/phone-socket-error';
import { identityScope } from '@/buzz/identity-records';
import { readRoomCoverageWatermark } from '@/buzz/room-live-state';
import { sharedChatLinkStore } from '@/buzz/chat-link-store';
import type { UseRoomSurfaceSessionResult } from './useRoomSurfaceSession';

it.each([
  ['disconnect', new PhoneSocketDisconnectedError()],
  ['deadline', Object.assign(new MonolithRequestTimeoutError(), { socketRequest: true })],
])('mounts a cold transcript on first subscription after an opening %s', async (_kind, error) => {
  controls.connectionReady = false;
  controls.roomError = error;
  let current!: UseRoomSurfaceSessionResult;
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(React.createElement(Harness, {
      channelId: 'room-a', capture: (value: UseRoomSurfaceSessionResult) => { current = value; },
    }));
  });
  await flushEffects();
  try {
    expect(controls.roomReads).toBe(1);
    expect(current.roomSurface).toBeNull();
    expect(current.hydrationError).toBeNull();
    expect(renderer.root.findAllByType('message-row')).toHaveLength(0);

    const view = roomView('room-a');
    const text = 'Message from before the connection returned';
    controls.roomError = null;
    controls.roomResponse = {
      ...view,
      messages: [{
        id: 'opening-message', text, createdAt: 10, author: view.viewer.identity, presentation: 'message',
      }],
    };
    controls.connectionReady = true;
    controls.connectionGeneration++;
    const subscribed = () => controls.subscriptions[0]!.emit({
      monolithLive: { type: 'subscribed', roomId: 'room-a' },
    });
    await act(async () => {
      subscribed();
      subscribed();
    });

    expect(renderer.root.findAllByType('message-row')[0]?.props.children).toBe(text);
    expect(current.roomSurface?.room.id).toBe('room-a');
    expect(controls.roomReads).toBe(2);
  } finally {
    await act(async () => renderer.unmount());
  }
});

it('reads once on open and once per reconnect, including recovery after a failed reconcile', async () => {
  const working = {
    requestId: 'ruby-request', agentPubkey: 'ruby', status: 'working' as const,
    startedAt: 10, createdAt: 10, version: 1,
  };
  controls.roomResponse = { ...roomView('room-a'), latestAgentTurns: [working] };
  let current!: UseRoomSurfaceSessionResult;
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(React.createElement(Harness, {
      channelId: 'room-a', capture: (value: UseRoomSurfaceSessionResult) => { current = value; },
    }));
  });
  await flushEffects();
  expect(current.roomSurface?.latestAgentTurns[0]?.status).toBe('working');
  expect(controls.roomReads).toBe(1);
  await act(async () => {
    controls.subscriptions[0]!.emit({ monolithLive: { type: 'subscribed', roomId: 'room-a' } });
  });
  expect(controls.roomReads).toBe(1);

  controls.roomError = new Error('Server process stopped');
  controls.connectionReady = false;
  await act(async () => {
    controls.subscriptions[0]!.emit({
      monolithLive: { type: 'invalidate', roomId: 'room-a', reason: 'reconnect' },
    });
  });
  expect(controls.roomReads).toBe(1);
  controls.connectionReady = true;
  controls.connectionGeneration++;
  await act(async () => {
    controls.subscriptions[0]!.emit({ monolithLive: { type: 'subscribed', roomId: 'room-a' } });
  });
  expect(controls.roomReads).toBe(2);
  expect(current.roomSurface?.latestAgentTurns[0]?.status).toBe('working');

  controls.roomError = null;
  controls.connectionGeneration++;
  controls.roomResponse = {
    ...roomView('room-a'),
    latestAgentTurns: [{ ...working, status: 'complete', version: 2 }],
    messages: [{
      id: 'ruby-answer', text: 'Ruby finished during server replacement.', createdAt: 20,
      author: { pubkey: 'ruby', kind: 'agent', name: 'Ruby' }, presentation: 'message',
      requestId: working.requestId,
    }],
  };
  const reads = controls.roomReads;
  // A later operation has reopened the socket. The new process acknowledges
  // subscription admission, but does not replay the missed turn/message deltas.
  await act(async () => {
    controls.subscriptions[0]!.emit({ monolithLive: { type: 'subscribed', roomId: 'room-a' } });
  });
  expect(controls.roomReads).toBe(reads + 1);
  expect(current.roomSurface?.latestAgentTurns[0]?.status).toBe('complete');
  expect(renderer.root.findAllByType('message-row').at(-1)?.props.children)
    .toBe('Ruby finished during server replacement.');
  await flushEffects();
  expect(controls.roomReads).toBe(reads + 1);
  expect(controls.subscriptions).toHaveLength(1);
  expect(controls.transportCount).toBe(1);
  expect(controls.explicitReconnects).toBe(0);
  await act(async () => renderer.unmount());
});

it('handles watermark-gap with one coalesced covering read, skips reconnect reread on clean watermark replay, and seeds message-delta chatLinks before paint', async () => {
  const scope = identityScope('https://relay.test', 'viewer');
  const linkStore = sharedChatLinkStore();
  linkStore.reset();
  controls.roomResponse = { ...roomView('room-a'), coverageWatermark: 'wm-open-1' };
  let current!: UseRoomSurfaceSessionResult;
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(React.createElement(Harness, {
      channelId: 'room-a', capture: (value: UseRoomSurfaceSessionResult) => { current = value; },
    }));
  });
  await flushEffects();
  expect(controls.roomReads).toBe(1);
  expect(readRoomCoverageWatermark(scope, 'room-a')).toBe('wm-open-1');

  // Initial subscribed updates stored watermark without extra read.
  await act(async () => {
    controls.subscriptions[0]!.emit({
      monolithLive: { type: 'subscribed', roomId: 'room-a', coverageWatermark: 'wm-sub-1' },
    });
  });
  expect(readRoomCoverageWatermark(scope, 'room-a')).toBe('wm-sub-1');
  expect(controls.roomReads).toBe(1);

  // Live message-delta seeds chatLinks synchronously before paint.
  const linkKey = 'thread:notes';
  await act(async () => {
    controls.subscriptions[0]!.emit({
      monolithLive: {
        type: 'message-delta',
        roomId: 'room-a',
        message: {
          id: 'live-msg-link',
          text: 'See #notes',
          createdAt: 30,
          presentation: 'message',
          author: { pubkey: 'ruby', kind: 'agent', name: 'Ruby' },
        },
        chatLinks: {
          [linkKey]: { kind: 'thread', key: linkKey, name: 'Notes', roomId: 'thread-1', parentRoomId: 'room-a' },
        },
      },
    });
  });
  expect(linkStore.read('room-a', linkKey)).toMatchObject({ kind: 'thread', name: 'Notes', roomId: 'thread-1' });

  // Clean watermark replay on reconnect skips redundant full readRoom.
  controls.connectionGeneration++;
  await act(async () => {
    controls.subscriptions[0]!.emit({
      monolithLive: { type: 'subscribed', roomId: 'room-a', coverageWatermark: 'wm-sub-2' },
    });
  });
  expect(readRoomCoverageWatermark(scope, 'room-a')).toBe('wm-sub-2');
  expect(controls.roomReads).toBe(1);

  // watermark-gap clears stored watermark and triggers ONE coalesced covering read even when followed by subscribed.
  controls.roomResponse = null;
  controls.connectionGeneration++;
  await act(async () => {
    controls.subscriptions[0]!.emit({
      monolithLive: { type: 'invalidate', roomId: 'room-a', reason: 'watermark-gap' },
    });
    controls.subscriptions[0]!.emit({
      monolithLive: { type: 'invalidate', roomId: 'room-a', reason: 'watermark-gap' },
    });
    controls.subscriptions[0]!.emit({
      monolithLive: { type: 'subscribed', roomId: 'room-a', coverageWatermark: 'wm-after-gap' },
    });
  });
  expect(controls.roomReads).toBe(2);
  expect(readRoomCoverageWatermark(scope, 'room-a')).toBe('wm-after-gap');
  await act(async () => {
    controls.responses[0]!.apply({ ...roomView('room-a'), coverageWatermark: 'wm-recovered' });
  });
  expect(readRoomCoverageWatermark(scope, 'room-a')).toBe('wm-recovered');
  expect(current.roomSurface?.room.id).toBe('room-a');

  await act(async () => renderer.unmount());
  linkStore.reset();
});
