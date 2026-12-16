import { useCallback, useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import { AppState } from 'react-native';
import type { RoomView } from '@beeline/api-contract/phone';
import { dismissNativePresentedNotificationsForChannel, dismissNativePresentedNotificationsForChannels } from '@/push/presented-notifications';
import { ReadCursorAdvancer, readBoundaries } from '@/buzz/read-cursor-advance';
import type { ChatDisplayMessage } from '@/buzz/room-view-presentation';
import type { RoomViewClient } from '@/sync/transport/room-view-client';

/**
 * The viewer's read boundary for one Room visit. One advancer per visit
 * debounces the viewport's reports and writes the boundary the reader reached;
 * switching Rooms drops whatever it still held for the old Room.
 */
export function useRoomReadCursor({
  channelId, openToken, targetMessageId, notificationResponseId, isFocused, userPubkey, roomClient, roomSurface,
  isCornerRef, authoritativeRead,
}: {
  channelId: string;
  openToken?: string;
  targetMessageId?: string;
  notificationResponseId?: string;
  isFocused: boolean;
  userPubkey: string;
  roomClient: RoomViewClient | null;
  roomSurface: RoomView | null;
  isCornerRef: React.RefObject<boolean>;
  /** A network read of this Room finished during the visit. */
  authoritativeRead: boolean;
}) {
  const channelIdRef = useRef(channelId);
  const isFocusedRef = useRef(isFocused);
  isFocusedRef.current = isFocused;
  const roomClientRef = useRef(roomClient);
  roomClientRef.current = roomClient;
  const targetOpen = useMemo(() => ({ pending: Boolean(targetMessageId) }),
    [channelId, targetMessageId, notificationResponseId]);
  const finishTargetJump = useCallback(() => { targetOpen.pending = false; }, [targetOpen]);
  const activeTarget = useRef(targetOpen);
  activeTarget.current = targetOpen;
  const openedVisit = useRef<string | null>(null);
  const readCursorRef = useRef<ReadCursorAdvancer | null>(null);
  const readCursorViewerRef = useRef(userPubkey);
  const readViewportRef = useRef<{ roomId: string; viewer: string;
    chronological: readonly ChatDisplayMessage[]; visible: readonly ChatDisplayMessage[] } | null>(null);
  if (readCursorRef.current === null) {
    readCursorRef.current = new ReadCursorAdvancer((messageId) => {
      const roomId = channelIdRef.current;
      const viewport = readViewportRef.current;
      void roomClientRef.current?.markRead(roomId, messageId).then(async () => {
        const boundaries = viewport?.roomId === roomId ? readBoundaries(viewport.chronological) : [];
        const end = boundaries.findIndex(row => row.id === messageId);
        const readMessageIds = boundaries.slice(0, end + 1).map(row => row.id);
        await dismissNativePresentedNotificationsForChannels(
          [{ channelId: roomId, messageId, readMessageIds }],
          { keepActionOutcomes: true },
        );
      }).catch(() => undefined);
    }, undefined, () => roomClientRef.current !== null);
  }
  useEffect(() => {
    channelIdRef.current = channelId;
    // A different Room under a mounted surface is its own fresh visit.
    readCursorRef.current?.resume();
    // Leaving drops the boundary the debounce still held for the Room being left.
    return () => readCursorRef.current?.cancel();
  }, [channelId]);
  useLayoutEffect(() => {
    const previous = readCursorViewerRef.current;
    readCursorViewerRef.current = userPubkey;
    if (previous && previous !== userPubkey) readCursorRef.current?.cancel();
  }, [userPubkey]);
  useLayoutEffect(() => {
    if (roomClient) readCursorRef.current?.retry();
  }, [roomClient]);
  useEffect(() => {
    if (!isFocused) readCursorRef.current?.flush();
  }, [isFocused]);
  useEffect(() => {
    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'background' || state === 'inactive') readCursorRef.current?.flush();
    });
    return () => subscription.remove();
  }, []);

  useEffect(() => {
    const key = JSON.stringify([channelId, openToken]);
    if (targetMessageId) {
      if (targetOpen.pending) readCursorRef.current?.cancel();
      openedVisit.current = null;
      return;
    }
    const newest = roomSurface?.messages.at(-1)?.id;
    if (!isFocused || !authoritativeRead || !roomClient || roomSurface?.room.id !== channelId || !newest ||
      AppState.currentState === 'background' || AppState.currentState === 'inactive' ||
      openedVisit.current === key) return;
    openedVisit.current = key;
    readCursorRef.current?.resume();
    readCursorRef.current?.openAt(newest);
  }, [channelId, openToken, targetMessageId, targetOpen, isFocused, authoritativeRead, roomClient, roomSurface]);

  // An all-read Room clears its presented notifications on each fresh read.
  const lastShadeRead = useRef<RoomView | null>(null);
  useEffect(() => {
    if (!isFocused || !authoritativeRead || roomSurface?.room.id !== channelId || lastShadeRead.current === roomSurface) return;
    lastShadeRead.current = roomSurface;
    if (roomSurface.viewer.readCursor?.firstUnreadMessageId !== null) return;
    void dismissNativePresentedNotificationsForChannel(channelId).catch((error) =>
      console.log('Failed to dismiss read notifications:', error));
  }, [channelId, isFocused, authoritativeRead, roomSurface]);

  const advanceReadCursor = useCallback(
    (chronological: readonly ChatDisplayMessage[], visible: readonly ChatDisplayMessage[], caughtUp = false) => {
      readViewportRef.current = { roomId: channelIdRef.current, viewer: readCursorViewerRef.current, chronological, visible };
      if (!isFocusedRef.current || activeTarget.current.pending) return;
      if (AppState.currentState === 'background' || AppState.currentState === 'inactive') return;
      readCursorRef.current?.observe(chronological, visible, caughtUp);
    },
    [],
  );

  const markUnreadFrom = useCallback(async (messageId: string) => {
    if (isCornerRef.current) return;
    // The reader said this message is unread. Stop the viewport from reading
    // it again on the next report, then move the server boundary.
    openedVisit.current = JSON.stringify([channelId, openToken]);
    readCursorRef.current?.suspend();
    try {
      await roomClientRef.current?.markUnread(channelIdRef.current, messageId);
    } catch (error) {
      readCursorRef.current?.resume();
      throw error;
    }
  }, [channelId, openToken, isCornerRef]);

  const acknowledgeReadMark = useCallback((messageId: string) => {
    readCursorRef.current?.resume();
    readCursorRef.current?.acknowledge(messageId);
  }, []);

  return { readCursorRef, readCursorViewerRef, advanceReadCursor, finishTargetJump, markUnreadFrom, acknowledgeReadMark };
}
