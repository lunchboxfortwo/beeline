import * as Notifications from 'expo-notifications';
import { consumedNotificationResponses } from '@/push/consumed-notification-responses';
import { initialNotificationPath } from '@/push/notification-response';
import { prefetchPushRoom } from '@/push/push-room-prefetch';
import { restoreLastPage } from '@/navigation/last-page';

/** @public Expo Router uses this hook to choose the first native screen before mounting it. */
export function redirectSystemPath({ path, initial }: { path: string; initial: boolean }): string | Promise<string> {
  return initial ? initialNotificationPath(path, {
    getLastResponse: Notifications.getLastNotificationResponseAsync,
    defaultActionIdentifier: Notifications.DEFAULT_ACTION_IDENTIFIER,
    consumedResponses: consumedNotificationResponses,
    prefetchRoom: prefetchPushRoom,
  }).then(restoreLastPage) : path;
}
