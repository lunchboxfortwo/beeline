import React from 'react';
import type { ViewProps } from 'react-native';
import { YStack } from 'tamagui';
import { TURN_LINE_BAR_MARGIN_BOTTOM } from '@/buzz/room-bottom-chrome';

/**
 * The status line's fixed geometry (`room-bottom-chrome`): the bar's bottom
 * spacer lives here as a measured constant inside the shared fixed-height
 * in-flow status band above the composer. The line's content is drawn by
 * `TurnProgressLine`.
 */
export function TurnLineBar({ inset = true, children, ...rest }: ViewProps & { inset?: boolean }) {
  // The line sits inside the fixed-height in-flow status row above the
  // composer, so it adds no height and stays one row.
  return (
    <YStack {...(rest as React.ComponentProps<typeof YStack>)} width="100%" minWidth={0} paddingHorizontal={inset ? '4' : 0}>
      {children}
      <YStack height={TURN_LINE_BAR_MARGIN_BOTTOM} pointerEvents="none" />
    </YStack>
  );
}
