import AsyncStorage from '@react-native-async-storage/async-storage';
import { createConsumedNotificationResponseStore } from './notification-response';

export const consumedNotificationResponses = createConsumedNotificationResponseStore(AsyncStorage);
