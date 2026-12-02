import * as React from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { RoomView, RoomViewMessage } from '@beeline/api-contract/phone';
import type { ChatDisplayMessage } from './room-view-presentation';
import { createRoomMessageProjector, reconcileRoomView } from './room-view-presentation';
import { useRoomMessageRecords } from './room-store';
import { createRoomTranscriptStore } from './room-transcript-store';

vi.mock('react-native-mmkv', () => ({
  MMKV: class {
    getString() {
      return undefined;
    }
    set() {}
    delete() {}
    getAllKeys() {
      return [];
    }
  },
}));

const originalConsoleError = console.error;
beforeAll(() => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  vi.spyOn(console, 'error').mockImplementation((message?: unknown, ...args: unknown[]) => {
    if (typeof message === 'string' && message.startsWith('react-test-renderer is deprecated')) {
      return;
    }
    originalConsoleError(message, ...args);
  });
});

afterAll(() => vi.restoreAllMocks());

describe('FRAME-BUDGET gate — server-indexed Room surfaces', () => {
  it('keeps untouched rows and their reply proof stable through a live refetch', () => {
    const rootId = '1'.repeat(64);
    const parentId = '2'.repeat(64);
    const firstMessage: RoomViewMessage = {
      id: parentId,
      text: 'Agent reply',
      createdAt: 2,
      author: { pubkey: 'a'.repeat(64), kind: 'agent', name: 'Codex' },
      presentation: 'message',
      reply: { channelId: 'room', eventId: rootId, rootId },
      reference: { channelId: 'room', eventId: parentId, rootId },
    };
    const view = (messages: readonly RoomViewMessage[]): RoomView => ({
      room: {
        id: 'room',
        workspaceId: 'workspace',
        name: 'Room',
        archived: false,
        createdAt: 1,
        updatedAt: 2,
      },
      messages,
      members: [],
      viewer: {
        identity: { pubkey: 'b'.repeat(64), kind: 'human', name: 'Captain' },
        role: 'owner',
        permissions: { send: true, manage: true },
      },
      watchFilters: [{ kinds: [9], '#h': ['room'] }],
    });
    const first = view([firstMessage]);
    const second = view([
      {
        ...firstMessage,
        id: '3'.repeat(64),
        text: 'Live arrival',
        createdAt: 3,
        reference: {
          channelId: 'room',
          eventId: '3'.repeat(64),
          rootId: '3'.repeat(64),
        },
        reply: undefined,
      },
      structuredClone(firstMessage),
    ]);
    const projector = createRoomMessageProjector();
    const frames: ChatDisplayMessage[][] = [];
    let selected: ChatDisplayMessage[] = [];
    let renderer: ReactTestRenderer | undefined;
    let previous: RoomView | null = null;
    function Projection({ view: current }: { view: RoomView }) {
      const [messages] = useRoomMessageRecords('scope', current.room.id, [current.messages]);
      selected = projector.project(messages, current.viewer.identity.pubkey);
      return null;
    }
    const show = (view: RoomView) => {
      const stable = reconcileRoomView(previous, view);
      previous = stable;
      act(() => {
        if (renderer) renderer.update(React.createElement(Projection, { view: stable }));
        else renderer = create(React.createElement(Projection, { view: stable }));
      });
      frames.push(selected);
    };
    show(first);
    const heldProof = frames[0]![0]!.reference;
    show(second);

    expect(frames).toHaveLength(2);
    const refetchedParent = frames[1]!.find((message) => message.id === parentId);
    expect(refetchedParent).toBe(frames[0]![0]);
    expect(refetchedParent!.reference).toBe(heldProof);

    const edited = view([{ ...structuredClone(firstMessage), text: 'Agent reply edited' }]);
    show(edited);
    const changedProjection = selected[0]!;
    expect(changedProjection).not.toBe(refetchedParent);
    expect(changedProjection.text).toBe('Agent reply edited');

    const otherViewerProjection = projector.project(edited.messages, 'c'.repeat(64))[0]!;
    expect(otherViewerProjection).not.toBe(changedProjection);
    projector.reset();
    expect(projector.project(edited.messages, 'c'.repeat(64))[0]).not.toBe(otherViewerProjection);
    act(() => renderer?.unmount());
  });

  it.each(['echo-first', 'ack-first'])('keeps one signed row through %s and an outbox restore', order => {
    const store = createRoomTranscriptStore();
    const provisional = { id: 'pending', text: 'Sending', timestamp: 1, isUser: true };
    const signed = { ...provisional, id: 'signed' };
    const echo = { id: signed.id, text: signed.text, createdAt: 1 } as RoomViewMessage;
    store.append([provisional]);
    store.projectTranscriptRows([provisional]);
    const ids = store.getState().orderedIds;
    const receiveEcho = () => store.projectTranscriptRows([provisional], store.prepareMessages([[echo]], ''));
    if (order === 'echo-first') receiveEcho();
    store.reconcile(provisional.id, signed.id);
    if (order === 'ack-first') receiveEcho();
    store.append([signed]);
    store.projectTranscriptRows([signed]);
    expect(store.getState().orderedIds).toBe(ids);
    expect(store.getState().rowsById.get('pending')).toBe(signed);
    expect(store.getState().pendingOutboxIds).toEqual([]);

    const restored = createRoomTranscriptStore();
    restored.append([{ ...signed, transcriptKey: provisional.id }]);
    expect(restored.getState().pendingOutboxIds).toEqual(['signed']);
    restored.projectTranscriptRows([signed], restored.prepareMessages([[echo]], ''));
    expect(restored.getState().orderedIds).toEqual(ids);
    expect(restored.getState().pendingOutboxIds).toEqual([]);
  });
});
