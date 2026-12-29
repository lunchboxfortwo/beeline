import React from 'react';
import { ListItem, XStack, YStack } from 'tamagui';
import { AtSign, Settings, Users } from 'lucide-react-native';
import { CountPill, Glyph, HEIGHT, T } from '@/ui/grammar';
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

/** The desktop sidebar's places above the chats (build spec → desktop sidebar). */
export type SidePlace = { key: 'tray' | 'people' | 'settings'; label: string; icon: typeof AtSign };
export const SIDE_PLACES: SidePlace[] = [
  { key: 'tray', label: 'Tasks', icon: AtSign },
  { key: 'people', label: 'Team', icon: Users },
  { key: 'settings', label: 'Settings', icon: Settings },
];

/** Tasks, Team or Settings in the sidebar: shared rail gutter, readable body type, and rounded selection pill. */
export function SidePlaceRow({ place, selected, count, onPress }: { place: SidePlace; selected: boolean; count?: number; onPress: () => void }) {
  return (
    <DesktopSidebarRow
      label={place.label}
      selected={selected}
      onPress={onPress}
      accessibilityState={{ selected }}
      testID={`side-${place.key}`}
    >
      <XStack width={20} height={20} alignItems="center" justifyContent="center" flexShrink={0}>
        <Glyph icon={place.icon} size={18} color={selected ? 'ink' : undefined} />
      </XStack>
      <YStack flex={1} minWidth={0}>
        <T v={selected ? 'heading' : 'body'} color={selected ? 'ink' : 'secondary'} numberOfLines={1}>{place.label}</T>
      </YStack>
      {count ? <CountPill n={count} /> : null}
    </DesktopSidebarRow>
  );
}
