import React from 'react';
import { XStack, YStack } from 'tamagui';
import { AtSign, Settings, Users } from 'lucide-react-native';
import { CountPill, Glyph, T } from '@/ui/grammar';
import { DesktopSidebarRow } from './DesktopSidebarRow';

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
