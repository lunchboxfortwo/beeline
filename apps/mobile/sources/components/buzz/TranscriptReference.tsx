import React from 'react';
import { XStack, YStack } from 'tamagui';
import { Inked, T } from '@/ui/grammar';

import { ConversationGlyph } from './MicGlyph';

/** Clamped provenance preview; the reply body itself wraps in full. */
export function TranscriptReference({ children, viewer = false, onPress, accessibilityLabel, testID }: {
  children: React.ReactNode; viewer?: boolean; onPress?: () => void;
  accessibilityLabel?: string; testID?: string;
}) {
  const previewProps = { v: "code", color: "secondary", numberOfLines: 1, flexShrink: 1, minWidth: 0 } as const;
  return <YStack minWidth={0} marginBottom="1" testID={testID}
    {...(onPress && {
      accessibilityRole: 'button' as const, accessibilityLabel, hitSlop: 6, cursor: 'pointer' as const,
      onPress: (event: { stopPropagation(): void }) => {
        event.stopPropagation();
        onPress();
      },
    })}>
    {viewer ? <XStack alignItems="center" gap="1" minWidth={0}>
      <Inked color="needsYou" glyph={ConversationGlyph} size={14} />
      <T {...previewProps}>{children}</T>
    </XStack> : <T {...previewProps}>{children}</T>}
  </YStack>;
}
