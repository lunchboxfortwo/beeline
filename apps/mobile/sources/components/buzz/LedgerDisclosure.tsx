import React from 'react';
import { XStack, YStack, type YStackProps } from 'tamagui';
import { HEIGHT, Inked, T } from '@/ui/grammar';
import { CHEVRON_ROW_SIZE, ChevronGlyph } from './ChevronGlyph';

/** Shared steps, repository-event and system-line disclosure row. */
export function LedgerDisclosure({
  expanded,
  onPress,
  children,
  rowTestID,
  accessibilityLabel,
  accessibilityState,
  chevronDirection,
  singleLine = false,
  textToggle = false,
}: {
  /** Rich system text that ends in its own more/less word, so no chevron. */
  textToggle?: boolean;
  expanded: boolean;
  onPress: NonNullable<YStackProps['onPress']>;
  children: React.ReactNode;
  rowTestID?: string;
  accessibilityLabel: string;
  accessibilityState: { expanded: boolean };
  chevronDirection?: 'right' | 'down' | 'up';
  singleLine?: boolean;
}) {
  if (textToggle)
    return (
      <YStack
        accessibilityRole="button"
        accessibilityLabel={accessibilityLabel}
        accessibilityState={accessibilityState}
        aria-expanded={expanded}
        onPress={onPress}
        minHeight={HEIGHT.control}
        minWidth={44}
        testID={rowTestID}
      >
        {children}
      </YStack>
    );
  return (
    <XStack
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={accessibilityState}
      aria-expanded={expanded}
      onPress={onPress}
      minHeight={HEIGHT.control}
      minWidth={44}
      justifyContent="flex-start"
      alignItems="center"
      gap="1"
      testID={rowTestID}
    >
      <T v="meta" color="secondary" flexShrink={1} minWidth={0} numberOfLines={singleLine ? 1 : undefined}>
        {children}
      </T>
      <YStack width={CHEVRON_ROW_SIZE} flexShrink={0} justifyContent="center">
        <Inked
          color="secondary"
          glyph={ChevronGlyph}
          direction={chevronDirection ?? (expanded ? 'up' : 'down')}
          size={CHEVRON_ROW_SIZE}
        />
      </YStack>
    </XStack>
  );
}
/** Shared container without additional transcript spacing. */
export function LedgerLogGroup(props: YStackProps) {
  return <YStack {...props} />;
}
