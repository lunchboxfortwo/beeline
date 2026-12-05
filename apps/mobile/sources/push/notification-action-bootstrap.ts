import { installNotificationActions } from './notification-action-runtime';

// Android can deliver the task while the bundle loads, before any screen mounts.
installNotificationActions();
