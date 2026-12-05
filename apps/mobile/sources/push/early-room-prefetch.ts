import * as Notifications from 'expo-notifications';
import { Platform } from 'react-native';
import { prefetchPushRoom } from './push-room-prefetch';
import { getNotificationResponseId, getTappedNotificationTarget, type ConsumedNotificationResponseStore } from './notification-response';

/** Begin the cold push read as the JS bundle starts, before the root mounts. */
export function prefetchLastPushedRoom(consumed: Pick<ConsumedNotificationResponseStore, 'has'>): void {
  if (Platform.OS !== 'android' && Platform.OS !== 'ios') return;
  try {
    const response = Notifications.getLastNotificationResponse();
    if (response?.actionIdentifier !== Notifications.DEFAULT_ACTION_IDENTIFIER) return;
    const target = getTappedNotificationTarget(response);
    const responseId = getNotificationResponseId(response, target);
    if (
      responseId && target?.target === 'message' && target.workspaceId &&
      target.roomId === target.channelId && !target.cornerId
    ) {
      const prefetch = () => prefetchPushRoom(responseId, target.channelId, target.messageId);
      if (Platform.OS === 'android') prefetch();
      else void consumed.has(responseId).then((handled) => { if (!handled) prefetch(); }).catch(() => undefined);
    }
  } catch {
    // Native response replay still runs from the root layout if the sync
    // getter is unavailable in this runtime.
  }
}
