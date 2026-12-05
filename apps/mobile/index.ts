// Must be FIRST: cryptographically-secure random polyfill for Hermes
// (react-native-get-random-values provides crypto.getRandomValues which
// @noble/hashes, @noble/curves, and nostr-tools require at import time).
import 'react-native-get-random-values';
import './sources/navigation/launch-fonts-bootstrap';
import './sources/polyfills/arrayFindLast';
import './sources/polyfills/usePressability';
import './sources/push/notification-action-bootstrap';
import './sources/buzz/sentry-entry';

import './sources/polyfills/screenOrientation';
import './sources/polyfills/webViewport';
import './sources/push/early-room-prefetch-bootstrap';
import './sources/display';
import 'expo-router/entry';
import { installReadClearTask } from './sources/push/read-clear-runtime';

// iOS clears a Room's notifications when the server says it was read elsewhere.
installReadClearTask();
