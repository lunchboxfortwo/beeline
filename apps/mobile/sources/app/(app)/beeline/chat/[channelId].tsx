/** Room route: header, transcript, and composer are the open, not a last-message pixel. */
import React, { memo, useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import { useIsFocused, useNavigation } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import type { ParamListBase } from '@react-navigation/native';
import { roomTransitionWork } from '@/buzz/room-transition-work';
import { useLocalSearchParams } from 'expo-router';
import { peekBuzzViewerContext } from '@/auth/buzz-identity-storage';
import { beginRoomVisit } from '@/buzz/room-open-trace';
import {
  claimVisiblePendingCornerAttempt,
  parsePendingCornerAttemptId,
  usePendingCornerAttempt,
} from '@/buzz/pending-corner-attempt';
import { hydrateRoomVisitFromDisk, prepareRoomVisit } from '@/buzz/room-visit-preparation';
import { RoomPresentationContext } from '@/buzz/room-presentation-context';
import { RoomOpenTraceOverlay } from '@/components/buzz/RoomOpenTraceOverlay';
import type { NotificationAnchor } from './useChatRoomOwner';
import { BuzzChatSurface } from './_chat-surface';
import {
  useRoomSurfaceSession,
  type RoomSurfaceSessionBindings,
} from './useRoomSurfaceSession';

const RoomSurface = memo(function RoomSurface(props: React.ComponentProps<typeof BuzzChatSurface>) {
  return <BuzzChatSurface {...props} />;
}, (previous, next) =>
  previous.anchor === next.anchor &&
  previous.bindingsRef === next.bindingsRef &&
  (Object.keys(previous.session) as Array<keyof typeof previous.session>).every(
    (key) => Object.is(previous.session[key], next.session[key]),
  ));

export default function BuzzChat() {
  const { channelId, openToken, attemptId: rawAttemptId, notificationResponseId, notificationMessageId, notificationTarget } =
    useLocalSearchParams<NotificationAnchor & { channelId: string; openToken?: string; attemptId?: string }>();
  const anchor = useMemo(() => ({ notificationResponseId, notificationMessageId, notificationTarget }),
    [notificationResponseId, notificationMessageId, notificationTarget]);
  const decodedId = channelId ? decodeURIComponent(channelId) : '';
  const pendingAttemptId = rawAttemptId?.trim() || parsePendingCornerAttemptId(decodedId);
  const pendingAttempt = usePendingCornerAttempt(pendingAttemptId);
  const boundCornerId =
    pendingAttempt?.status === 'bound' ? pendingAttempt.authoritativeCornerId : null;
  const sessionChannelId = pendingAttemptId
    ? (boundCornerId ?? (parsePendingCornerAttemptId(decodedId) ? '' : decodedId))
    : decodedId;
  // Expo can reuse this route when a deep link replaces only its parameters.
  // The session refs, transcript window and composer must belong to one Room,
  // while an optimistic New Thread attempt keeps one mounted RoomVisit across
  // pending -> authoritative cornerId binding so composer focus/draft persist.
  return (
    <RoomVisit
      key={pendingAttemptId ? `attempt:${pendingAttemptId}` : decodedId}
      channelId={sessionChannelId}
      routeChannelId={decodedId}
      attemptId={pendingAttemptId}
      openToken={openToken}
      anchor={anchor}
    />
  );
}

function RoomVisit({
  channelId: decodedId,
  routeChannelId,
  openToken,
  attemptId,
  anchor,
}: {
  channelId: string;
  routeChannelId: string;
  openToken?: string;
  attemptId?: string;
  anchor: NotificationAnchor;
}) {
  const isFocused = useIsFocused();
  const navigation = useNavigation<NativeStackNavigationProp<ParamListBase>>();

  useEffect(() => {
    if (!attemptId || !isFocused) return;
    return claimVisiblePendingCornerAttempt(attemptId);
  }, [attemptId, isFocused]);

  useEffect(() => {
    if (!attemptId || !decodedId || routeChannelId === decodedId) return;
    navigation.setParams({ channelId: decodedId });
  }, [attemptId, decodedId, navigation, routeChannelId]);

  useLayoutEffect(() => {
    let finish: (() => void) | undefined;
    const start = navigation.addListener('transitionStart', () => {
      finish ??= roomTransitionWork.begin();
    });
    const end = navigation.addListener('transitionEnd', () => {
      finish?.();
      finish = undefined;
    });
    return () => {
      start();
      end();
      finish?.();
    };
  }, [navigation]);
  const bindingsRef = useRef<RoomSurfaceSessionBindings>({
    resetTranscript: () => undefined,
    restoreOutboxMessages: () => undefined,
    dismissOptimisticMessage: () => undefined,
    observeRoomSurface: () => undefined,
  });

  useLayoutEffect(() => {
    if (!isFocused || !decodedId) return;
    const viewer = peekBuzzViewerContext();
    if (viewer) {
      const prepared = prepareRoomVisit(viewer.relayUrl, viewer.viewerPubkey, decodedId);
      if (!prepared) {
        void hydrateRoomVisitFromDisk(viewer.relayUrl, viewer.viewerPubkey, decodedId);
      }
    }
    beginRoomVisit(decodedId, 'route-mount');
  }, [decodedId, isFocused]);

  const session = useRoomSurfaceSession({
    channelId: decodedId,
    isFocused,
    openToken,
    targetMessageId: anchor.notificationMessageId ?? anchor.notificationTarget,
    notificationResponseId: anchor.notificationResponseId,
    bindingsRef,
  });

  return (
    <RoomPresentationContext.Provider value={session.liveDraftStore}>
      <RoomSurface anchor={anchor} session={session} bindingsRef={bindingsRef} />
      <RoomOpenTraceOverlay />
    </RoomPresentationContext.Provider>
  );
}
