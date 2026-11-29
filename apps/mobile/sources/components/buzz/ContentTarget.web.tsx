import React from 'react';
import type { AccessibilityRole } from 'react-native';
import { YStack } from 'tamagui';
import { WEB_BYLINE_TARGET_LAYOUT, webContentPressable } from '@/ui/grammar-root';
import type { ContentTargetProps } from './ContentTarget';

export function ContentTarget(props: ContentTargetProps) {
  if (!props.webPress) {
    const { webPress, ...target } = props;
    return <YStack {...target} />;
  }
  // Tamagui's web onLongPress also fires on an ordinary click. Use the browser
  // responder for targets that handle both gestures and contain nested actions.
  const WebContentPressable = webContentPressable();
  return (
    <WebContentPressable
      accessibilityHint={props.accessibilityHint}
      accessibilityLabel={props.accessibilityLabel}
      accessibilityRole={props.accessibilityRole as AccessibilityRole | undefined}
      onPress={props.onPress}
      onLongPress={props.onLongPress}
      testID={props.testID}
      {...(props.webPress === 'byline' ? WEB_BYLINE_TARGET_LAYOUT : undefined)}
    >
      {props.children}
    </WebContentPressable>
  );
}
