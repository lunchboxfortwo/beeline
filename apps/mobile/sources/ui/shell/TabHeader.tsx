import React, { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useState } from 'react';
import type { NativeScrollEvent, NativeSyntheticEvent } from 'react-native';
import { router, type Href } from 'expo-router';
import { Separator, YStack } from 'tamagui';
import { isWorkspaceListView } from '@beeline/api-contract/phone';
import { getEffectiveRelayUrl, loadBuzzIdentity } from '@/auth/buzz-identity-storage';
import { saveActiveCommunityId } from '@/buzz/community-storage';
import { workspaceRailItem } from '@/buzz/room-view-presentation';
import { mobileSurfaceCache, surfaceAddress } from '@/buzz/surface-storage';
import { BuzzCommunityShell, useCommunityDrawer, type CommunityRailItem } from '@/components/buzz/CommunityRail';
import { SafeTop } from '@/ui/grammar';
import { ChatListHeader } from '@/ui/screens/chats/ChatListHeader';
import { TAB_ROUTES, type Tab } from './tab-routes';
import { SharedTabHeaderHeight, SharedTabHeaderStandIn } from './PhoneTabScreen';

type HeaderProps = Omit<React.ComponentProps<typeof ChatListHeader>, 'onWorkspace'> & { scrolled: boolean };
const HeaderHost = createContext<((header: HeaderProps) => () => void) | null>(null);
export const TAB_HEADER_EDGE_HEIGHT = 1;

/**
 * The shell owns the header; a mounted tab supplies only its controls. On the
 * phone it also gives each tab root the space the overlaid header takes
 * (`SharedTabHeaderHeight`), remembered per tab and search state: an open
 * Chats search is taller than every other header, and a tab returns to the
 * height it was last measured at instead of settling after layout. The
 * header is opaque canvas, so rows scrolled or moving under it never show.
 *
 * While a page is pushed over a tab root, the overlay is hidden and the root
 * draws the same header in its own reserved space (`SharedTabHeaderStandIn`).
 * That copy moves with the root during a push, a back press or a swipe back,
 * so the root's rows stay under it on every frame; once the route is a tab
 * root again, the overlay replaces it in the same commit.
 */
export function TabHeaderHost({workspaceName,children,tab,restingHeight,searchHeight=restingHeight,visible=true,host=true}:{workspaceName:string;children:React.ReactNode;visible?:boolean;
    /** The tab this header serves, which keys its measured heights. */
    tab:Tab;
    /** The space reserved for a header not yet measured in its current state. */
    restingHeight:number;
    /** The same for an open Chats search, so the list moves on the frame the search opens. */
    searchHeight?:number;
    /** False on desktop: tabs draw their own header, and the children keep their place in the tree. */
    host?:boolean}) {
    const [slot,setSlot]=useState<{key:symbol;header:HeaderProps}|null>(null);
    const register=useCallback((header:HeaderProps)=>{
        const key=Symbol();setSlot({key,header});
        return ()=>setSlot(current=>current?.key===key?null:current);
    },[]);
    const header=slot?.header;
    const searching=Boolean(header?.search?.open&&header.onSearch);
    const mode=`${tab}:${searching?'search':'rest'}`;
    const [heights,setHeights]=useState<Partial<Record<string,number>>>({});
    // Hidden, the header measures zero; a tab root under a pushed page keeps its spacing.
    const measure=(height:number)=>{if(height>0)setHeights(current=>current[mode]===height?current:{...current,[mode]:height});};
    const standIn = useMemo(() => host && !visible ? (
        <MountedTabHeader {...header} workspaceName={workspaceName} scrolled={header?.scrolled ?? false} />
    ) : null, [header, host, visible, workspaceName]);
    return <HeaderHost.Provider value={host?register:null}>
        <SharedTabHeaderHeight.Provider value={host?(heights[mode]??(searching?searchHeight:restingHeight)):null}>
            <SharedTabHeaderStandIn.Provider value={standIn}>
                {children}
            </SharedTabHeaderStandIn.Provider>
        </SharedTabHeaderHeight.Provider>
        {/* Never flattened: Android Fabric lost this wrapper when display came back on after a deep-link start, and the app stayed blank. */}
        {host ? <YStack position="absolute" top={0} left={0} right={0} zIndex={1} collapsable={false} backgroundColor="canvas"
            display={visible?'flex':'none'} onLayout={event=>measure(event.nativeEvent.layout.height)} testID="shared-tab-header">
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
