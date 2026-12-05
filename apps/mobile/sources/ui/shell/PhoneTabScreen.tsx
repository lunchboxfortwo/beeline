import React, { createContext, useContext } from 'react';
import { YStack } from 'tamagui';
import { useWorkBoardNeedsYouCount } from '@/buzz/work-board-store';
import { useActiveCommunityId } from '@/buzz/use-active-community';
import { TabBar } from './TabBar';
import { isTabRootPath, tabForPath, type Tab } from './tab-routes';

/** The shared bar's height on phone, null on desktop, or undefined outside the workspace shell. */
export const SharedTabBarHeight = createContext<number | null | undefined>(undefined);
/** The space the phone shell's overlaid header occupies on a tab root. */
export const SharedTabHeaderHeight = createContext<number | null>(null);
/** The shell's header, for a tab root to draw in that space while a page is pushed over it; null otherwise. */
export const SharedTabHeaderStandIn = createContext<React.ReactNode>(null);

/**
 * A phone stack screen and the tab bar its route draws. The four tab roots
 * share the shell's bar, so switching tabs changes only the page; a root
 * reserves the bar's height. Any other place draws its own bar, and a chat or
 * thread none (their composer owns the keyboard edge), viewers, the shared
 * browser and setup. A bar in flow under the stack disappeared only after a
 * pushed chat's first frame, and the composer started one bar height too
 * high, then dropped; the shared bar sits over the stack and never resizes it.
 * A root under a pushed page draws the shell's header in its reserved space,
 * so a back gesture reveals the root with its header in place.
 */
export function PhoneTabScreen({ route, children }: { route: { name: string }; children: React.ReactElement }) {
    const path = `/${route.name}`;
    const active = tabForPath(path);
    if (!active) return children;
    return <PhoneTabFrame active={active} root={isTabRootPath(path)}>{children}</PhoneTabFrame>;
}

function PhoneTabFrame({ active, root, children }: { active: Tab; root: boolean; children: React.ReactElement }) {
    const shared = useContext(SharedTabBarHeight);
    const sharedHeader = useContext(SharedTabHeaderHeight);
    const standIn = useContext(SharedTabHeaderStandIn);
    // Keep the scene inside the same wrapper across breakpoint changes.
    return (
        <YStack flex={1}>
            {root && sharedHeader !== null && (
                <YStack height={sharedHeader} flexShrink={0} overflow="hidden" backgroundColor="canvas"
                    pointerEvents={standIn ? 'none' : undefined} testID="tab-header-space">
                    {standIn}
                </YStack>
            )}
            {children}
            {shared !== null && (root && shared !== undefined ? <YStack height={shared} /> : <PhoneTabBar active={active} />)}
        </YStack>
    );
}

export function PhoneTabBar({ active }: { active: Tab }) {
    const workspaceId = useActiveCommunityId() ?? undefined;
    const tagsCount = useWorkBoardNeedsYouCount(workspaceId);
    return <TabBar active={active} tagsCount={tagsCount} />;
}
