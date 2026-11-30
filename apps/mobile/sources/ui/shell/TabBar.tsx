import React from 'react';
import { Platform } from 'react-native';
import { router } from 'expo-router';
import { Separator, Tabs, XStack, YStack, useThemeName } from 'tamagui';
import { AtSign, Hash, Settings, Users } from 'lucide-react-native';
import { CountPill, Glyph, HEIGHT, SafeBottom, STEP, T, TYPE_PRESETS, type TextSize } from '@/ui/grammar';

import { TAB_ROUTES, type Tab } from './tab-routes';

const TABS: { value: Tab; label: string; icon: typeof Hash }[] = [
    { value: 'chats', label: 'Chats', icon: Hash },
    { value: 'tags', label: 'Tasks', icon: AtSign },
    { value: 'people', label: 'Team', icon: Users },
    { value: 'settings', label: 'Settings', icon: Settings },
];

// Phone text sizes can wrap "People" to "Peopl" + a hidden "e"; native keeps one line and shrinks to fit.
// Large system text stops at 1.3x so all four labels keep one size; shrinking only "Settings" read as uneven.
// Web has no shrink-to-fit (it would cut the label with an ellipsis), and its labels fit already.
const ONE_LINE = Platform.OS === 'web' ? {} : { numberOfLines: 1, adjustsFontSizeToFit: true, minimumFontScale: 0.5, maxFontSizeMultiplier: 1.3 };
const labelMaxFontScale = Platform.OS === 'web' ? Infinity : ONE_LINE.maxFontSizeMultiplier!;
const glyphHeight = 20;
const countPillHeight = 24;
const separatorHeight = 1;

/**
 * The whole bar's height before it is measured: the separator, the list's
 * vertical padding, then the taller of the tab's minimum and its own padding
 * around its glyph (or count pill) over its label at this text size and
 * system font scale, and the bottom safe area. The shell reserves it on the
 * first frame; a measured height (zoom, rotation, a wrapped web label)
 * replaces it.
 */
export function tabBarHeightEstimate({ textSize, fontScale, bottomInset, badge = false }: {
    textSize: TextSize; fontScale: number; bottomInset: number; badge?: boolean;
}) {
    const label = TYPE_PRESETS[textSize].meta.line * Math.min(fontScale, labelMaxFontScale);
    // Tamagui's Tabs.Tab, at its default md size, pads its content by `$2` above and below.
    const tab = STEP['2'] + STEP['1'] + (badge ? countPillHeight : glyphHeight) + STEP['1'] + label + STEP['2'];
    return Math.ceil(separatorHeight + 2 * STEP['2'] + Math.max(HEIGHT.tabBar, tab) + bottomInset);
}

/** The phone's four places. Chats leads; Tasks carries the live count. The lit tab has a bold label and a heavier icon. */
export const TabBar = React.memo(function TabBar({ active, tagsCount = 0 }: { active: Tab; tagsCount?: number }) {
    const stone = useThemeName().includes('stone');
    // A tab press returns to that place's root, not on top of a pushed page.
    const go = (tab: string) => {
        if (router.canDismiss()) router.dismissAll();
        router.replace(TAB_ROUTES[tab as Tab] as never);
    };
    return (
        <>
            <Separator borderColor="stroke" />
            <Tabs value={active} onValueChange={go} flexShrink={0} testID="tab-bar">
                <Tabs.List justifyContent="space-around" paddingVertical="2" backgroundColor="canvas">
                    {TABS.map((tab) => (
                        <Tabs.Tab key={tab.value} value={tab.value} flex={1} minHeight={HEIGHT.tabBar} flexDirection="column" gap="1" backgroundColor="canvas" aria-label={tab.label} testID={`tab-${tab.value}`}>
                            <YStack alignItems="center" paddingTop="1">
                                <XStack gap="1" alignItems="center">
                                    <Glyph icon={tab.icon} color={active === tab.value && stone ? 'ink' : undefined} accent={active === tab.value && !stone} strong={active === tab.value} />
                                    {tab.value === 'tags' && tagsCount ? <CountPill n={tagsCount} /> : null}
                                </XStack>
                            </YStack>
                            <T v={active === tab.value ? 'metaStrong' : 'meta'} color={active === tab.value ? (stone ? 'ink' : 'needsYou') : 'secondary'} {...ONE_LINE}>{tab.label}</T>
                        </Tabs.Tab>
                    ))}
                </Tabs.List>
            </Tabs>
            <SafeBottom />
        </>
    );
});
