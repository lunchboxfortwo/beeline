import { controls, roomView, Harness, flushEffects } from './test-support-useRoomSurfaceSession.test-support.js';
import * as React from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { describe, expect, it, vi } from 'vitest';
import { RoomViewHttpError } from '@/sync/transport/room-view-client';
import type { ChatListView, RoomView, RoomViewMessage } from '@beeline/api-contract/phone';
import * as runtimeConfig from '@/buzz/runtime-config';
import * as roomViewClient from '@/sync/transport/room-view-client';
import { prefetchRoomOpen } from '@/push/push-room-prefetch';
import { dispatchRoomOpenTap } from '@/buzz/room-open-prefetch';
import { identityScope } from '@/buzz/identity-records';
import {
  offerRoomView,
  roomMessageRecord,
  roomSurfaceRecords,
  roomTailNeedsCoverage,
  roomTurns,
} from '@/buzz/room-store';
import { getRoomCornerSummary, seedRoomCornerSummary } from '@/buzz/room-corner-store';
import { readRoomCoverageWatermark, recordRoomCoverageWatermark } from '@/buzz/room-store';
import { sharedChatLinkStore } from '@/buzz/chat-link-store';
import { nextSurfaceStamp } from '@/buzz/surface-clock';
import type { UseRoomSurfaceSessionResult } from './useRoomSurfaceSession';

const VIEWER = 'viewer';
const AGENT = 'agent-a';
const RELAY = 'https://relay.test';
const ROOM = 'room-a';

function msg(index: number): RoomViewMessage {
  return {
    id: `msg-${String(index).padStart(2, '0')}`,
    text: `Message ${index}`,
    createdAt: 1_000 + index,
    presentation: 'message',
    author: { pubkey: index % 2 === 0 ? AGENT : VIEWER, kind: index % 2 === 0 ? 'agent' : 'human', name: index % 2 === 0 ? 'Ruby' : 'Captain' },
  };
}

describe('coherent room open session integration', () => {
  it('R1: prefetchRoomOpen fires read() immediately on tap when sidebar trails cached M1..M29 and Frame 1 renders all 29 older rows + M30', async () => {
    const scope = identityScope(RELAY, VIEWER);
    const cached29 = Array.from({ length: 29 }, (_, idx) => msg(idx + 1));
    const newest30 = msg(30);

    // ChatListView records M30 before room open.
    const listView = {
      workspace: { id: 'workspace', name: 'Beeline', role: 'owner', updatedAt: 1 },
      viewer: { pubkey: VIEWER, kind: 'human', name: 'Captain' },
      chats: [{ room: roomView(ROOM).room, latestMessage: newest30 }],
      watchFilters: [],
      truncated: false,
    } as ChatListView;
    roomSurfaceRecords.store(
      { relayOrigin: RELAY, viewerPubkey: VIEWER, endpoint: '/workspace/:id/chats', params: { workspaceId: 'workspace' } },
      listView,
      nextSurfaceStamp(),
    );
    expect(roomTailNeedsCoverage(scope, ROOM)).toBe(true);

    // Cached room holds M1..M29 (restored at stamp 0 on tap).
    controls.hotViewer = true;
    controls.cached = {
      ...roomView(ROOM),
      messages: cached29,
      members: [
        { identity: { pubkey: VIEWER, kind: 'human', name: 'Captain' }, role: 'owner' },
        { identity: { pubkey: AGENT, kind: 'agent', name: 'Ruby' }, role: 'member', presence: { status: 'online', observedAt: 1_500 } },
      ],
    };
    offerRoomView(scope, controls.cached, 0, { authoritative: false });

    // Tapping the chat fires read() immediately instead of holding back behind afterPaint.
    const configSpy = vi.spyOn(runtimeConfig, 'getBuzzRuntimeConfig').mockReturnValue({
      monolithUrl: RELAY,
      relayUrl: 'https://usebeeline.app',
    });
    let firstRender: UseRoomSurfaceSessionResult | undefined;
    let current!: UseRoomSurfaceSessionResult;
    let renderer!: ReactTestRenderer;
    try {
      prefetchRoomOpen(ROOM);
      expect(controls.roomReads).toBe(1);

      await act(async () => {
        renderer = create(
          React.createElement(Harness, {
            channelId: ROOM,
            capture: (value: UseRoomSurfaceSessionResult) => {
              firstRender ??= value;
              current = value;
            },
          }),
        );
      });

      // Frame 1 paints all 29 saved older messages together with M30 AND cached agent presence.
      expect(firstRender?.roomSurface?.messages.map((m) => m.id)).toEqual([
        ...cached29.map((m) => m.id),
        newest30.id,
      ]);
      expect(firstRender?.heartbeatPresences[AGENT]).toEqual({
        agentPubkey: AGENT,
        status: 'online',
        observedAt: 1_500,
      });
      expect(current.roomSurface?.messages).toHaveLength(30);
    } finally {
      configSpy.mockRestore();
      if (renderer) await act(async () => renderer.unmount());
    }
  });

  it('purges the room store, chat links and corner summary immediately on terminal 403 and retires watchGeneration', async () => {
    const scope = identityScope(RELAY, VIEWER);
    const cachedMessage = msg(1);
    const workingTurn = {
      agentPubkey: AGENT,
      requestId: 'req-1',
      status: 'working' as const,
      createdAt: 1_000,
      version: 1,
    };
    controls.hotViewer = true;
    controls.cached = {
      ...roomView(ROOM),
      messages: [cachedMessage],
      latestAgentTurns: [workingTurn],
    };
    offerRoomView(scope, controls.cached, nextSurfaceStamp(), { authoritative: true });
    seedRoomCornerSummary(ROOM, { cornerCount: 2, openCorners: [] });
    recordRoomCoverageWatermark(scope, ROOM, 'wm-before-403');
    sharedChatLinkStore().seed(ROOM, {
      'thread:secret': { kind: 'thread', key: 'thread:secret', name: 'Secret', roomId: 'corner-secret', parentRoomId: ROOM },
    }, nextSurfaceStamp());
    expect(roomMessageRecord(scope, ROOM, cachedMessage.id)).toBeDefined();
    expect(roomTurns(scope, ROOM)).toHaveLength(1);
    expect(getRoomCornerSummary(ROOM)?.cornerCount).toBe(2);
    expect(readRoomCoverageWatermark(scope, ROOM)).toBe('wm-before-403');
    expect(sharedChatLinkStore().read(ROOM, 'thread:secret')).toBeTruthy();

    let current!: UseRoomSurfaceSessionResult;
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(
        React.createElement(Harness, {
          channelId: ROOM,
          capture: (value: UseRoomSurfaceSessionResult) => { current = value; },
        }),
      );
    });
    await flushEffects();

    // Server returns terminal 403.
    await act(async () => controls.responses[0]!.error(new RoomViewHttpError(403, 'forbidden')));

    expect(current.roomSurface).toBeNull();
    expect(roomMessageRecord(scope, ROOM, cachedMessage.id)).toBeUndefined();
    expect(roomTurns(scope, ROOM)).toEqual([]);
    expect(getRoomCornerSummary(ROOM)).toBeUndefined();
    expect(readRoomCoverageWatermark(scope, ROOM)).toBeUndefined();
    expect(sharedChatLinkStore().read(ROOM, 'thread:secret')).toBeUndefined();
    expect(current.heartbeatPresences).toEqual({});

    // A late socket event after terminal 403 is ignored because watchGeneration retired.
    const readsAfter403 = controls.roomReads;
    await act(async () => {
      controls.subscriptions[0]!.emit({
        monolithLive: { type: 'invalidate', roomId: ROOM, reason: 'message' },
      });
    });
    expect(controls.roomReads).toBe(readsAfter403);
    expect(current.roomSurface).toBeNull();

    await act(async () => renderer.unmount());
  });

  it('preserves per-flight commandsDuringRead and cursorDuringRead across concurrent room reads and ignores out-of-order stale reads', async () => {
    controls.cached = roomView(ROOM);
    let current!: UseRoomSurfaceSessionResult;
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(
        React.createElement(Harness, {
          channelId: ROOM,
          capture: (value: UseRoomSurfaceSessionResult) => { current = value; },
        }),
      );
    });
    await flushEffects();
    expect(controls.roomReads).toBe(1);

    // Start a second overlapping read while read #1 is still in flight.
    await act(async () => {
      void current.readRoom();
    });
    expect(controls.roomReads).toBe(2);

    // Live frames arrive while both reads are in flight.
    const liveCommands = [{ agentPubkey: AGENT, requestId: 'cmd-in-flight', createdAt: 1_200 }];
    const liveCursor = { messageId: 'msg-01', firstUnreadMessageId: null };
    await act(async () => {
      controls.subscriptions[0]!.emit({
        monolithLive: { type: 'room-commands', roomId: ROOM, commands: liveCommands },
      });
      controls.subscriptions[0]!.emit({
        monolithLive: { type: 'read-state', roomId: ROOM, readCursor: liveCursor },
      });
    });

    // Resolving read #2 applies the live commands & cursor.
    const newerView = { ...roomView(ROOM), messages: [msg(2)] };
    await act(async () => controls.responses[0]!.apply(newerView));
    expect(current.roomSurface?.pendingAgentCommands).toEqual(liveCommands);
    expect(current.roomSurface?.viewer.readCursor).toEqual(liveCursor);
    expect(current.roomSurface?.messages.map((m) => m.id)).toEqual(['msg-02']);

    // Stale read #1 completing after read #2 must NOT overwrite read #2's newer view.
    const staleView = { ...roomView(ROOM), messages: [msg(1)], pendingAgentCommands: [] };
    await act(async () => controls.responses[0]!.apply(staleView));
    expect(current.roomSurface?.pendingAgentCommands).toEqual(liveCommands);
    expect(current.roomSurface?.messages.map((m) => m.id)).toEqual(['msg-02']);

    await act(async () => renderer.unmount());
  });

  it('cold room and thread taps navigate synchronously with zero network wait while reads stream asynchronously', async () => {
    const configSpy = vi.spyOn(runtimeConfig, 'getBuzzRuntimeConfig').mockReturnValue({
      monolithUrl: RELAY,
      relayUrl: 'https://usebeeline.app',
    });
    const pendingResolvers: Array<(view: RoomView) => void> = [];
    const readSpy = vi.spyOn(roomViewClient, 'readPushedMonolithRoom').mockImplementation(() => {
      controls.roomReads += 1;
      return new Promise<RoomView>((resolve) => {
        pendingResolvers.push(resolve);
      });
    });
    const targets = [
      { id: 'cold-chat', name: 'Cold Chat', corner: undefined },
      {
        id: 'cold-thread',
        name: 'Cold Thread',
        corner: { parentRoomId: ROOM, status: 'active' as const },
      },
    ];

    try {
      for (const target of targets) {
        controls.hotViewer = true;
        controls.cached = null;
        const readsBefore = controls.roomReads;
        const events: string[] = [];
        const navigate = vi.fn((roomId: string) => {
          events.push(`navigate:${roomId}`);
        });

        // Tap returns synchronously before any network response resolves (0 ms hold).
        dispatchRoomOpenTap(target.id, { navigate });
        expect(navigate).toHaveBeenCalledExactlyOnceWith(target.id);
        expect(events).toEqual([`navigate:${target.id}`]);
        expect(controls.roomReads).toBe(readsBefore + 1);
        expect(pendingResolvers).toHaveLength(1);

        // Mounting the screen immediately succeeds while the network read is still pending.
        let firstRender: UseRoomSurfaceSessionResult | undefined;
        let current!: UseRoomSurfaceSessionResult;
        let renderer!: ReactTestRenderer;
        await act(async () => {
          renderer = create(
            React.createElement(Harness, {
              channelId: target.id,
              capture: (value: UseRoomSurfaceSessionResult) => {
                firstRender ??= value;
                current = value;
              },
            }),
          );
        });
        await flushEffects();

        expect(firstRender?.roomSurface).toBeNull();
        expect(firstRender?.hydrationFailed).toBe(false);
        expect(firstRender?.hydrationError).toBeNull();
        expect(firstRender?.outbox).toBeDefined();

        // Once the in-flight network read resolves, the transcript streams in cleanly.
        const freshView = {
          ...roomView(target.id),
          room: {
            ...roomView(target.id).room,
            name: target.name,
            ...(target.corner ? { corner: target.corner } : {}),
          },
          messages: [msg(1)],
        };
        await act(async () => {
          pendingResolvers.shift()!(freshView);
        });
        await flushEffects();
        expect(current.roomSurface?.room.id).toBe(target.id);
        expect(current.roomSurface?.messages.map((m) => m.id)).toEqual(['msg-01']);

        await act(async () => renderer.unmount());
      }
    } finally {
      readSpy.mockRestore();
      configSpy.mockRestore();
    }
  });
});
