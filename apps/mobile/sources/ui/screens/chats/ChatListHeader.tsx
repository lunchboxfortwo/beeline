import React from 'react';
import { Input, ToggleGroup, XStack, YStack } from 'tamagui';
import { ChevronDown, Search, X } from 'lucide-react-native';
import Svg, { Path } from 'react-native-svg';
import { DECORATIVE_GLYPH_PROPS } from '@/components/buzz/decorative-glyph';
import { Btn, Glyph, HEIGHT, STEP, T } from '@/ui/grammar';
import type { SearchChip } from './chat-tree-model';

export type ChatSearch = { open: boolean; query: string; chips: SearchChip[] };
export const CLOSED_SEARCH: ChatSearch = { open: false, query: '', chips: [] };

const CHIPS: { value: SearchChip; label: string }[] = [
  { value: 'unread', label: 'Unread' },
  { value: 'pinned', label: 'Pinned' },
];

/**
 * The open search header's height: its padding, the field row and the chip
 * row. Both rows have a fixed control height and the padding is the fixed
 * `$2` step, so Text size and system font scale do not change it. The phone
 * shell reserves this on the frame search opens, before it is measured.
 */
export const SEARCH_HEADER_HEIGHT = 3 * STEP['2'] + 2 * HEIGHT.control;

/** The plus reaches the same edges of the viewBox as the adjacent Search icon. */
function NewChatGlyph({ size = 24, color = 'currentColor', strokeWidth = 2 }: {
  size?: number;
  color?: string;
  strokeWidth?: number;
}) {
  return (
    <Svg {...DECORATIVE_GLYPH_PROPS} width={size} height={size} viewBox="0 0 24 24" fill="none"
      stroke={color} strokeWidth={strokeWidth} strokeLinecap="round">
      <Path d="M3 12h18M12 3v18" />
    </Svg>
  );
}

/** The workspace title is static across tab controls, searches and row updates. */
const WorkspaceSwitcher=React.memo(function WorkspaceSwitcher({name,open}:{name:string;open?:()=>void}) {
  // A long name truncates rather than pushing Search and New chat off the edge.
  return open ? <Btn kind="quiet" label={`Workspace: ${name}. Switch workspace`} paddingHorizontal="2" flexShrink={1} minWidth={0} onPress={open} testID="workspace-switcher">
    <XStack gap="1" alignItems="center" flexShrink={1} minWidth={0}><T v="heading" numberOfLines={1} flexShrink={1}>{name}</T><Glyph icon={ChevronDown} size={16} /></XStack>
  </Btn> : <YStack paddingHorizontal="2" flexShrink={1} minWidth={0}><T v="heading" numberOfLines={1}>{name}</T></YStack>;
});

/**
 * The list header (every phone tab and the desktop sidebar): the Workspace
 * name opens today's Workspace switcher, then that place's buttons. On Chats
 * and the sidebar those are Search and New chat; Search replaces the header
 * with a field and the Unread / Pinned chips.
 */
export function ChatListHeader({ workspaceName, onWorkspace, onNew, search, onSearch, actions }: {
  workspaceName: string;
  onWorkspace?: () => void;
  /** Absent when the viewer may not create a chat. */
  onNew?: () => void;
  /** Absent on tabs that do not search chats. */
  search?: ChatSearch;
  onSearch?: (next: ChatSearch) => void;
  /** A tab's own buttons, after Search and New chat. */
  actions?: React.ReactNode;
}) {
  const openRef=React.useRef(onWorkspace);openRef.current=onWorkspace;
  const open=React.useCallback(()=>openRef.current?.(),[]);
  if (search?.open && onSearch) {
    return (
      <YStack paddingHorizontal="3" paddingTop="2" paddingBottom="2" gap="2" backgroundColor="canvas" testID="header-search">
        <XStack gap="2" alignItems="center" height={HEIGHT.control}>
          <Glyph icon={Search} />
          <Input
            flex={1}
            minWidth={0}
            size="md"
            autoFocus
            placeholder="Search chats and threads"
            aria-label="Search chats and threads"
            value={search.query}
            onChangeText={(query: string) => onSearch({ ...search, query })}
            testID="room-search-input"
          />
          <Btn kind="icon" label="Close search" onPress={() => onSearch(CLOSED_SEARCH)} testID="room-search-close"><Glyph icon={X} /></Btn>
        </XStack>
        <ToggleGroup
          type="multiple"
          value={search.chips}
          onValueChange={(chips: string[]) => onSearch({ ...search, chips: chips as SearchChip[] })}
          aria-label="Search filters"
          flexDirection="row"
          alignSelf="flex-start"
          gap="2"
          backgroundColor="transparent"
        >
          {CHIPS.map((chip) => {
            const on = search.chips.includes(chip.value);
            return (
              <ToggleGroup.Item
                key={chip.value}
                value={chip.value}
                aria-label={chip.label}
                width="auto"
                height={HEIGHT.control}
                minHeight={HEIGHT.control}
                paddingHorizontal="3"
                borderRadius="full"
                borderWidth={1}
                borderColor={on ? 'needsYou' : 'strongStroke'}
                backgroundColor={on ? 'highlight' : 'canvas'}
                testID={`room-filter-${chip.value}`}
              >
                <T v="meta" color={on ? 'needsYou' : 'secondary'}>{chip.label}</T>
              </ToggleGroup.Item>
            );
          })}
        </ToggleGroup>
      </YStack>
    );
  }
  return (
    <XStack paddingHorizontal="2" height={HEIGHT.tabBar} alignItems="center" gap="1" backgroundColor="canvas" testID="chat-list-header">
      <XStack flex={1} minWidth={0}><WorkspaceSwitcher name={workspaceName} open={onWorkspace?open:undefined} /></XStack>
      <XStack gap="1">
        {search && onSearch ? <Btn kind="icon" label="Search" onPress={() => onSearch({ ...search, open: true })} testID="room-search-open"><Glyph icon={Search} /></Btn> : null}
        {onNew ? <Btn kind="icon" label="New chat" onPress={onNew} testID="new-chat"><Glyph icon={NewChatGlyph} /></Btn> : null}
        {actions}
      </XStack>
    </XStack>
  );
}
