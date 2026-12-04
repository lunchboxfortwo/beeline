import { useCallback, useMemo, useRef, useState, type MutableRefObject } from 'react';
import { AppState } from 'react-native';
import { appErrorCopy } from '@/buzz/app-error-copy';
import type { MessageSendState } from '@/buzz/message-outbox';
import type { createRoomOutbox } from '@/buzz/message-outbox-storage';
import { peekPreparedRoomOutbox } from '@/buzz/room-corner-storage';
import { displayOutboxMessages } from '@/buzz/room-transcript-store';
import { Modal } from '@/modal';
import type { RoomBindings } from './useRoom';

type RoomOutbox = ReturnType<typeof createRoomOutbox>;
export interface RoomOutboxHandle {
  current(): RoomOutbox | null;
  failedIds: ReadonlySet<string>;
  states: ReadonlyMap<string, MessageSendState>;
  retry(eventIds: readonly string[]): Promise<void>;
  dismiss(eventId: string): void;
}

function sendStates(outbox: RoomOutbox | null) {
  const states = new Map<string, MessageSendState>();
  const failed = new Set<string>();
  for (const record of outbox?.list() ?? []) {
    const state = outbox!.state(record.event.id);
    if (state) states.set(record.event.id, state);
    if (record.status === 'failed') failed.add(record.event.id);
  }
  return { states, failed };
}

/** A Room visit's unsent messages and their send states. */
export function useRoomOutbox({
  viewer, channelId, bindingsRef, isFocusedRef, readRoom,
}: {
  viewer: { relayUrl: string; viewerPubkey: string } | null;
  channelId: string;
  bindingsRef: MutableRefObject<RoomBindings>;
  isFocusedRef: MutableRefObject<boolean>;
  readRoom(): Promise<void>;
}) {
  const outboxRef = useRef<RoomOutbox | null>(undefined as never);
  if (outboxRef.current === undefined) {
    outboxRef.current = viewer && channelId ? peekPreparedRoomOutbox(viewer.relayUrl, viewer.viewerPubkey, channelId) : null;
  }
  const [sent, setSent] = useState(() => sendStates(outboxRef.current));

  const control = useMemo(() => ({
    /** Show this outbox's rows and states once it is restored; returns the stop. */
    attach(outbox: RoomOutbox, viewerPubkey: string, isCurrent: () => boolean) {
      let stop: (() => void) | undefined;
      let restoring: Promise<void> | undefined;
      const update = () => {
        if (!isCurrent()) return;
        if (isFocusedRef.current && AppState.currentState === 'active') void outbox.acknowledgeFailures();
        bindingsRef.current.restoreOutboxMessages(displayOutboxMessages(outbox.list(), viewerPubkey));
        const next = sendStates(outbox);
        setSent((current) => {
          const sameStates = current.states.size === next.states.size && [...next.states].every(([id, state]) =>
            current.states.get(id)?.kind === state.kind && current.states.get(id)?.text === state.text);
          const sameFailed = current.failed.size === next.failed.size && [...next.failed].every((id) => current.failed.has(id));
          return sameStates && sameFailed ? current
            : { states: sameStates ? current.states : next.states, failed: sameFailed ? current.failed : next.failed };
        });
      };
      return {
        restore: () => restoring ??= Promise.resolve().then(async () => {
          if (!isCurrent()) return;
          outboxRef.current = outbox;
          await outbox.restore();
          if (!isCurrent()) return;
          stop = outbox.subscribe(update);
          update();
        }),
        stop: () => {
          stop?.();
          outboxRef.current = null;
        },
      };
    },
    /** Server rows now hold these ids; their unsent copies go. */
    settle(ids: ReadonlySet<string>) {
      void outboxRef.current?.reconcile(ids);
      setSent((current) => {
        const failed = new Set([...current.failed].filter((id) => !ids.has(id)));
        return failed.size === current.failed.size ? current : { ...current, failed };
      });
    },
    reset() {
      setSent({ states: new Map(), failed: new Set() });
    },
  }), [bindingsRef, isFocusedRef]);

  const dismiss = useCallback((eventId: string) => {
    void outboxRef.current?.remove(eventId);
    setSent((current) => {
      const failed = new Set(current.failed);
      failed.delete(eventId);
      return { ...current, failed };
    });
    bindingsRef.current.dismissOptimisticMessage(eventId);
  }, [bindingsRef]);
  const retry = useCallback(async (eventIds: readonly string[]) => {
    try {
      const results = await outboxRef.current?.retry(eventIds);
      if (results?.some(Boolean)) await readRoom();
    } catch (error) {
      Modal.alert('Could not retry message', appErrorCopy(error));
    }
  }, [readRoom]);
  const outbox = useMemo<RoomOutboxHandle>(() => ({
    current: () => outboxRef.current, failedIds: sent.failed, states: sent.states, retry, dismiss,
  }), [dismiss, retry, sent]);
  return { outboxRef, outbox, control };
}
