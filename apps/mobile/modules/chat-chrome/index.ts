import { requireNativeViewManager, requireOptionalNativeModule } from 'expo-modules-core';
import type { ViewProps } from 'react-native';

type ChatChromeProps = ViewProps & {
  pinThreshold?: number;
  onChromeInsetChange?: (event: { nativeEvent: { bottom: number } }) => void;
};

export const ChatChromeHost = requireOptionalNativeModule('ChatChrome')
  ? requireNativeViewManager<ChatChromeProps>('ChatChrome')
  : null;
