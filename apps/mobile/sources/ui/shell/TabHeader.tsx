import React, { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useState } from 'react';
import type { NativeScrollEvent, NativeSyntheticEvent } from 'react-native';
import { router, type Href } from 'expo-router';
import { Separator, YStack } from 'tamagui';
import { isWorkspaceListView } from '@beeline/buzz-client';
import { getEffectiveRelayUrl, loadBuzzIdentity } from '@/auth/buzz-identity-storage';
import { saveActiveCommunityId } from '@/buzz/community-storage';
import { workspaceRailItem } from '@/buzz/room-view-presentation';
import { mobileSurfaceCache, surfaceAddress } from '@/buzz/surface-storage';
import { BuzzCommunityShell, useCommunityDrawer, type CommunityRailItem } from '@/components/buzz/CommunityRail';
import { SafeTop } from '@/ui/grammar';
import { ChatListHeader } from '@/ui/screens/chats/ChatListHeader';
import { TAB_ROUTES, type Tab } from './tab-routes';

type HeaderProps = Omit<React.ComponentProps<typeof ChatListHeader>, 'onWorkspace'> & { scrolled: boolean };
const HeaderHost = createContext<((header: HeaderProps) => () => void) | null>(null);
export const TAB_HEADER_EDGE_HEIGHT = 1;

/** The shell owns the header; a mounted tab supplies only its controls. */
export function TabHeaderHost({workspaceName,children,onHeightChange,onSearchModeChange,visible=true,host=true}:{workspaceName:string;children:React.ReactNode;visible?:boolean;
    onHeightChange?: (height: number) => void;
    onSearchModeChange?: (open: boolean) => void;
    /** False on desktop: tabs draw their own header, and the children keep their place in the tree. */
    host?:boolean}) {
    const [slot,setSlot]=useState<{key:symbol;header:HeaderProps}|null>(null);
    const register=useCallback((header:HeaderProps)=>{
        const key=Symbol();setSlot({key,header});
        return ()=>setSlot(current=>current?.key===key?null:current);
    },[]);
    const header=slot?.header;
    useLayoutEffect(()=>onSearchModeChange?.(Boolean(header?.search?.open)),[header?.search?.open,onSearchModeChange]);
    return <HeaderHost.Provider value={host?register:null}>
        {children}
        {/* Never flattened: Android Fabric lost this wrapper when display came back on after a deep-link start, and the app stayed blank. */}
        {host ? <YStack position="absolute" top={0} left={0} right={0} zIndex={1} collapsable={false}
            display={visible?'flex':'none'} onLayout={event=>onHeightChange?.(event.nativeEvent.layout.height)} testID="shared-tab-header">
            <MountedTabHeader {...header} workspaceName={workspaceName} scrolled={header?.scrolled ?? false} />
        </YStack> : null}
    </HeaderHost.Provider>;
}

/** Whether content has scrolled under a tab's header, and the scroll props that track it. */
export function useScrolledUnder() {
    const [scrolled, setScrolled] = useState(false);
    const onScroll = useCallback((event: NativeSyntheticEvent<NativeScrollEvent>) => {
        setScrolled(event.nativeEvent.contentOffset.y > 0);
    }, []);
    return { scrolled, scrollProps: { onScroll, scrollEventThrottle: 16 } };
}

/**
 * The fixed header every phone tab shares: the Workspace name opens the
 * Workspace rail, then that tab's own buttons. No line at rest; a hairline
 * once content scrolls under it.
 */
export function TabHeader(props: HeaderProps) {
    const register=useContext(HeaderHost);
    const {workspaceName,scrolled,onNew,search,onSearch,actions}=props;
    const header=useMemo(()=>({workspaceName,scrolled,onNew,search,onSearch,actions}),[workspaceName,scrolled,onNew,search,onSearch,actions]);
    useLayoutEffect(()=>register?.(header),[register,header]);
    return register ? null : <MountedTabHeader {...props} />;
}

function MountedTabHeader({scrolled,...header}:HeaderProps) {
    const drawer = useCommunityDrawer();
    return (
        <>
            <SafeTop />
            <ChatListHeader {...header} onWorkspace={drawer?.openDrawer} />
            <Separator borderBottomWidth={TAB_HEADER_EDGE_HEIGHT} borderColor={scrolled ? 'stroke' : 'transparent'} testID="tab-header-edge" />
        </>
    );
}

/**
 * The Workspace rail for Tags, People and Settings (Chats carries its own).
 * Choosing a Workspace makes it current and reopens the same tab on it.
 */
export function TabRail({ tab, workspaceId, children }: {
    tab: Exclude<Tab, 'chats'>; workspaceId?: string | null; children: React.ReactNode;
}) {
    const hosted=useContext(HeaderHost);
    return hosted ? <>{children}</> : <StandaloneTabRail tab={tab} workspaceId={workspaceId}>{children}</StandaloneTabRail>;
}

function StandaloneTabRail({tab,workspaceId,children}:{tab:Exclude<Tab,'chats'>;workspaceId?:string|null;children:React.ReactNode}) {
    const [viewer, setViewer] = useState<string | null>(null);
    const [communities, setCommunities] = useState<CommunityRailItem[]>([]);
    useEffect(() => {
        let cancelled = false;
        void (async () => {
            const [identity, relayUrl] = await Promise.all([loadBuzzIdentity(), getEffectiveRelayUrl()]);
            if (!identity || cancelled) return;
            setViewer(identity.publicKey);
            const list = await mobileSurfaceCache.read(surfaceAddress(relayUrl, identity.publicKey, '/workspaces'), isWorkspaceListView);
            if (!cancelled && list) setCommunities(list.workspaces.map(workspaceRailItem));
        })().catch(() => undefined);
        return () => { cancelled = true; };
    }, []);
    const select = useCallback((id: string | null) => {
        if (!id) return;
        if (viewer) void saveActiveCommunityId(viewer, id);
        router.replace({ pathname: TAB_ROUTES[tab], params: tab === 'settings' ? { workspaceId: id } : { communityId: id } } as never);
    }, [tab, viewer]);
    return (
        <BuzzCommunityShell communities={communities} activeCommunityId={workspaceId ?? null} onSelect={select}
            onAdd={() => router.push('/beeline/community' as Href)}>
            {children}
        </BuzzCommunityShell>
    );
}
