import AsyncStorage from '@react-native-async-storage/async-storage';
import { createConsumedNotificationResponseStore } from './notification-response';
import { prefetchLastPushedRoom } from './early-room-prefetch';

prefetchLastPushedRoom(createConsumedNotificationResponseStore(AsyncStorage));
