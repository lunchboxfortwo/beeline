import React, { useRef, useState } from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create } from 'react-test-renderer';
import { describe, expect, it, vi } from 'vitest';
import type { ChatDisplayMessage } from '@/buzz/room-view-presentation';

vi.mock('./chat-surface-values', () => ({ NO_SELECTED_MENTIONS: new Map(), COMPOSER_MIN_HEIGHT: 26 }));
vi.mock('react-native', () => ({ TextInput: 'input', Platform: { OS: 'ios' } }));
vi.mock('@react-navigation/native', () => ({ useFocusEffect: () => undefined }));
vi.mock('@/auth/buzz-identity-storage', () => ({ loadBuzzIdentity: vi.fn() }));
vi.mock('@/buzz/github-access-surface', () => ({ readGitHubAccess: vi.fn() }));
vi.mock('@/sync/transport', () => ({ BuzzRigTransport: class {} }));
vi.mock('@/modal', () => ({ Modal: { alert: vi.fn() } }));
vi.mock('@/buzz/viewer-conversation', () => ({
  publishViewerConversation: vi.fn(),
  removeViewerConversation: vi.fn(),
}));

import { useChatComposerSend } from './useChatComposerSend';
import { useSendConfirmationState } from './send-confirmation';

describe('useChatComposerSend zero-stall immediate dispatch', () => {
  it('persists outbox before network send without waiting on sendPreview painted frame', async () => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    const events: string[] = [];
    const painted = new Promise<void>(() => {
      // Intentionally never resolves: send must NOT block behind await painted.
    });
    const sendPreview = {
      show: vi.fn(() => {
        events.push('preview.show');
        return painted;
      }),
      reconcile: vi.fn(),
      remove: vi.fn(),
    };
    const transport = {
      ensureClient: async () => ({}),
      composeMessage: vi.fn(async () => {
        events.push('compose');
        return { id: 'signed-fast-1', created_at: 100 };
      }),
      composeReplyMessage: vi.fn(),
    };
    let resolveSend!: (value: object) => void;
    const outbox = {
      enqueue: vi.fn(async () => {
        events.push('outbox.enqueue');
      }),
      send: vi.fn(() => {
        events.push('outbox.send');
        return new Promise<object>((resolve) => {
          resolveSend = resolve;
        });
      }),
      get: () => ({ event: { id: 'signed-fast-1' } }),
    };

    const draft = {
      value: 'Ship immediately',
      set: (value: string) => {
        draft.value = value;
      },
      captureMessage: () => () => {
        draft.value = '';
        return true;
      },
    };
    const no = () => undefined;
    let send!: ReturnType<typeof useChatComposerSend>[0];

    function Harness() {
      const confirmation = useSendConfirmationState();
      const [, setSending] = useState(false);
      const inFlight = useRef(false);
      const input = useRef(draft.value);
      const args = [
        draft,
        input,
        null,
        { current: [] },
        inFlight,
        false,
        [],
        { current: new Map() },
        () => no,
        { current: new Map() },
        [],
        true,
        { current: () => outbox },
        false, // listPreview = !desktopTranscript && activePendingAttachments.length === 0 => true!
        confirmation.setReceivedSteer,
        confirmation.setPendingAck,
        setSending,
        false,
        no,
        null,
        'viewer',
        sendPreview,
        { request: no },
        no,
        no,
        false,
        null,
        false,
        null,
        no,
        null,
        [],
        transport,
        null,
        no,
        no,
        { state: () => undefined, hold: () => () => undefined, uploadAll: vi.fn() },
        'room-1',
        no,
        { current: draft },
        { current: 0 },
        { current: null },
        no,
        no,
        no,
        no,
        no,
        no,
        no,
        null,
        no,
        () => true,
        undefined,
        'viewer',
        undefined,
        {},
        0,
        {},
        new Map(),
        no,
        no,
      ];
      [send] = useChatComposerSend(args as unknown as Parameters<typeof useChatComposerSend>[0]);
      return null;
    }

    let tree!: ReturnType<typeof create>;
    try {
      act(() => {
        tree = create(<Harness />);
      });
      let pending!: ReturnType<typeof send>;
      await act(async () => {
        pending = send();
      });
      // Even though `painted` never resolved, preview painted, outbox persisted, and network send started!
      expect(events).toEqual(['preview.show', 'compose', 'outbox.enqueue', 'outbox.send']);
      await act(async () => {
        resolveSend({ message: { id: 'signed-fast-1' } as ChatDisplayMessage });
        expect(await pending).toBe(true);
      });
    } finally {
      act(() => tree.unmount());
    }
  });
});
