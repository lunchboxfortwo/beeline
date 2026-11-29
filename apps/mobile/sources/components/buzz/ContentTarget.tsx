import React from 'react';
import { YStack, type YStackProps } from 'tamagui';

export type ContentTargetProps =
  | (YStackProps & { webPress?: undefined })
  | (Omit<YStackProps, 'onPress' | 'onLongPress'> & {
      webPress: 'content' | 'byline';
      onPress?: () => void;
      onLongPress?: () => void;
    });

/** Shared rich-content target. Native Tamagui keeps tap and hold separate. */
export function ContentTarget({ webPress, ...props }: ContentTargetProps) {
  return <YStack {...props} />;
}
