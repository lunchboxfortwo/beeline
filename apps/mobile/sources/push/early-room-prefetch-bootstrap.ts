import { consumedNotificationResponses } from './consumed-notification-responses';
import { prefetchLastPushedRoom } from './early-room-prefetch';

prefetchLastPushedRoom(consumedNotificationResponses);
