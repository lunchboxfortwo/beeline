import React from 'react';
import { ListItem } from 'tamagui';
import { HEIGHT } from '@/ui/grammar';
import { useFinePointer } from '@/utils/use-fine-pointer';

type PressEvent = Parameters<NonNullable<React.ComponentProps<typeof ListItem>['onPress']>>[0];

type Props = {
  label: string;
  testID: string;
  children: React.ReactNode;
  selected?: boolean;
  twoLine?: boolean;
  accessibilityState?: { selected: boolean };
  onPressIn?: (event: PressEvent) => void;
  onPress: (event?: PressEvent) => void;
};

export function DesktopSidebarRow({ label, testID, children, selected, twoLine, accessibilityState, onPressIn, onPress }: Props) {
  const fine = useFinePointer();
  return (
    // ListItem needs an explicit role and tab stop on web to be a focusable button.
    <ListItem
      role="button"
      tabIndex={0}
      onKeyDown={(event: { key: string; preventDefault: () => void }) => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        onPress();
      }}
      minHeight={fine ? undefined : HEIGHT.control}
      paddingHorizontal="2"
      paddingVertical={twoLine || fine ? '1' : '0'}
      gap="2"
      alignItems={twoLine ? 'flex-start' : 'center'}
      justifyContent="flex-start"
      backgroundColor={selected ? 'highlight' : 'transparent'}
      borderRadius="md"
      onPressIn={onPressIn}
      onPress={onPress}
      aria-label={label}
      aria-current={selected ? 'page' : undefined}
      accessibilityRole="button"
      accessibilityState={accessibilityState}
      testID={testID}
    >
      {children}
    </ListItem>
  );
}
