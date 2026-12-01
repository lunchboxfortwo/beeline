import { controls, roomView, Harness, flushEffects } from './test-support-useRoomSurfaceSession.test-support.js';
import * as React from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { expect, it, vi } from 'vitest';
import { MonolithRequestTimeoutError } from '@/auth/monolith-session';
import { PhoneSocketDisconnectedError } from '@/sync/transport/phone-socket-error';
import { identityScope } from '@/buzz/identity-records';
import {
  clearRoomCoverageWatermark,
  readRoomCoverageWatermark,
  recordRoomCoverageWatermark,
} from '@/buzz/room-live-state';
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
      watermarkReplayed: true,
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

  // After the first gap read settles, a second watermark-gap burst triggers one fresh covering read.
  await act(async () => {
    controls.subscriptions[0]!.emit({
      monolithLive: { type: 'invalidate', roomId: 'room-a', reason: 'watermark-gap' },
    });
    controls.subscriptions[0]!.emit({
      monolithLive: { type: 'invalidate', roomId: 'room-a', reason: 'watermark-gap' },
    });
  });
  expect(controls.roomReads).toBe(3);
  await act(async () => {
    controls.responses[0]!.apply({ ...roomView('room-a'), coverageWatermark: 'wm-recovered-2' });
  });
  expect(readRoomCoverageWatermark(scope, 'room-a')).toBe('wm-recovered-2');

  await act(async () => renderer.unmount());
  linkStore.reset();
});

it('retains the covering read when reconnecting without sinceWatermarks even after LiveConnection records the fresh admission watermark', async () => {
  const { LiveConnection } = await vi.importActual<typeof import('@/sync/transport/live-connection')>(
    '@/sync/transport/live-connection',
  );
  const scope = identityScope('https://relay.test', 'viewer');
  clearRoomCoverageWatermark(scope, 'room-a');

  class FakeSocket {
    static instances: FakeSocket[] = [];
    readyState = 0;
    sent: string[] = [];
    onopen?: () => void;
    onmessage?: (event: { data: string }) => void;
    onerror?: () => void;
    onclose?: () => void;
    constructor() {
      FakeSocket.instances.push(this);
    }
    send(frame: string) {
      this.sent.push(frame);
    }
    open() {
      this.readyState = 1;
      this.onopen?.();
    }
    emit(frame: unknown) {
      this.onmessage?.({ data: JSON.stringify(frame) });
    }
    drop() {
      this.readyState = 3;
      this.onclose?.();
    }
    close() {
      this.readyState = 3;
    }
  }
  const previousWebSocket = globalThis.WebSocket;
  globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;

  const connection = new LiveConnection({
    authorization: async () => 'token',
    liveUrl: () => 'wss://relay.test/v1/phone/live',
    subscribeIdentityChange: () => () => {},
    coverageWatermark: (roomId) => readRoomCoverageWatermark(scope, roomId),
    onCoverageWatermark: (roomId, watermark) => recordRoomCoverageWatermark(scope, roomId, watermark),
    onWatermarkGap: (roomId) => clearRoomCoverageWatermark(scope, roomId),
  });

  controls.roomResponse = roomView('room-a');
  let current!: UseRoomSurfaceSessionResult;
  let renderer!: ReactTestRenderer;
  let stopTransport: (() => void) | undefined;
  try {
    await act(async () => {
      renderer = create(React.createElement(Harness, {
        channelId: 'room-a', capture: (value: UseRoomSurfaceSessionResult) => { current = value; },
      }));
    });
    await flushEffects();
    expect(controls.roomReads).toBe(1);
    expect(readRoomCoverageWatermark(scope, 'room-a')).toBeUndefined();

    let watermarkAtReconnectAdmission: string | undefined;
    stopTransport = await connection.register([{ '#h': ['room-a'] }], (event) => {
      controls.connectionReady = connection.commandState().ready;
      controls.connectionGeneration = connection.diagnostics().generation;
      if ('monolithLive' in event && event.monolithLive.type === 'subscribed' && event.monolithLive.coverageWatermark === 'wm-fresh') {
        watermarkAtReconnectAdmission = readRoomCoverageWatermark(scope, 'room-a');
      }
      controls.subscriptions[0]!.emit(event);
    });
    await Promise.resolve();
    const first = FakeSocket.instances[0]!;
    await act(async () => {
      first.open();
      first.emit({ type: 'subscribed', roomId: 'room-a' });
    });
    expect(controls.roomReads).toBe(1);

    // Reconnect with NO prior token while a message arrived during the outage.
    const missedText = 'Arrived during reconnect without a prior watermark';
    controls.roomResponse = {
      ...roomView('room-a'),
      coverageWatermark: 'wm-after-covering-read',
      messages: [{
        id: 'missed-outage-msg',
        text: missedText,
        createdAt: 40,
        presentation: 'message',
        author: { pubkey: 'ruby', kind: 'agent', name: 'Ruby' },
      }],
    };
    await act(async () => {
      first.drop();
      await Promise.resolve();
    });
    const second = FakeSocket.instances[1]!;
    await act(async () => {
      second.open();
    });
    const reconnectSubscribe = second.sent.map((frame) => JSON.parse(frame)).find((frame) => frame.type === 'subscribe');
    expect(reconnectSubscribe.sinceWatermarks).toBeUndefined();

    await act(async () => {
      second.emit({ type: 'subscribed', roomId: 'room-a', coverageWatermark: 'wm-fresh' });
    });
    await flushEffects();
    // LiveConnection recorded wm-fresh BEFORE notifying the listener, yet recovery still read.
    expect(watermarkAtReconnectAdmission).toBe('wm-fresh');
    expect(controls.roomReads).toBe(2);
    expect(current.roomSurface?.messages.at(-1)?.text).toBe(missedText);

    // Next reconnect sends sinceWatermarks and cleanly skips the covering read.
    await act(async () => {
      second.drop();
      await Promise.resolve();
    });
    const third = FakeSocket.instances[2]!;
    await act(async () => {
      third.open();
    });
    const replayedSubscribe = third.sent.map((frame) => JSON.parse(frame)).find((frame) => frame.type === 'subscribe');
    expect(replayedSubscribe.sinceWatermarks).toEqual({ 'room-a': 'wm-after-covering-read' });
    await act(async () => {
      third.emit({ type: 'subscribed', roomId: 'room-a', coverageWatermark: 'wm-replayed-3' });
    });
    expect(controls.roomReads).toBe(2);
    expect(readRoomCoverageWatermark(scope, 'room-a')).toBe('wm-replayed-3');

    // If a reconnect's token-bearing subscribe is silently skipped and a later tokenless subscribe
    // on the same socket gets admitted with a fresh watermark, the room still takes a covering read.
    await act(async () => {
      third.drop();
      await Promise.resolve();
    });
    const fourth = FakeSocket.instances[3]!;
    await act(async () => {
      fourth.open();
    });
    const skippedSubscribe = fourth.sent.map((frame) => JSON.parse(frame)).filter((frame) => frame.type === 'subscribe');
    expect(skippedSubscribe).toHaveLength(1);
    expect(skippedSubscribe[0].sinceWatermarks).toEqual({ 'room-a': 'wm-replayed-3' });

    clearRoomCoverageWatermark(scope, 'room-a');
    const missedAfterSkip = 'Arrived after skipped token subscribe and tokenless admission';
    controls.roomResponse = {
      ...roomView('room-a'),
      coverageWatermark: 'wm-after-skip-read',
      messages: [{
        id: 'missed-after-skip',
        text: missedAfterSkip,
        createdAt: 50,
        presentation: 'message',
        author: { pubkey: 'ruby', kind: 'agent', name: 'Ruby' },
      }],
    };
    const stopExtra = await connection.register([{ '#h': ['room-a'] }], () => undefined);
    try {
      const fourthSubscribes = fourth.sent.map((frame) => JSON.parse(frame)).filter((frame) => frame.type === 'subscribe');
      expect(fourthSubscribes).toHaveLength(2);
      expect(fourthSubscribes[1].sinceWatermarks).toBeUndefined();
      await act(async () => {
        fourth.emit({ type: 'subscribed', roomId: 'room-a', coverageWatermark: 'wm-fresh-after-skip' });
      });
      await flushEffects();
      expect(controls.roomReads).toBe(3);
      expect(current.roomSurface?.messages.at(-1)?.text).toBe(missedAfterSkip);
    } finally {
      stopExtra();
    }
  } finally {
    stopTransport?.();
    connection.dispose();
    globalThis.WebSocket = previousWebSocket;
    if (renderer) await act(async () => renderer.unmount());
  }
});
