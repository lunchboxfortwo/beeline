import React,{useCallback,useEffect,useMemo,useState,useSyncExternalStore} from 'react';
import {router,usePathname} from 'expo-router';
import {useWindowDimensions} from 'react-native';
import {useSafeAreaInsets} from 'react-native-safe-area-context';
import {YStack} from 'tamagui';
import { isWorkspaceListView } from '@beeline/api-contract/phone';
import {getEffectiveRelayUrl,loadBuzzIdentity} from '@/auth/buzz-identity-storage';
import {saveActiveCommunityId} from '@/buzz/community-storage';
import {useActiveCommunityId} from '@/buzz/use-active-community';
import {mobileSurfaceCache,surfaceAddress} from '@/buzz/surface-storage';
import {useSurfaceSnapshot} from '@/buzz/use-shared-surface';
import {workspaceRailItem} from '@/buzz/room-view-presentation';
import {clientResetGeneration,subscribeClientReset} from '@/sync/client-reset';
import {BuzzCommunityShell} from '@/components/buzz/CommunityRail';
import {useIsDesktop} from '@/utils/responsive';
import {HEIGHT,useTextSize} from '@/ui/grammar';
import {useWorkBoard,useWorkBoardNeedsYouCount} from '@/buzz/work-board-store';
import {SEARCH_HEADER_HEIGHT} from '@/ui/screens/chats/ChatListHeader';
import {TAB_HEADER_EDGE_HEIGHT,TabHeaderHost} from './TabHeader';
import {TAB_ROUTES,isTabRootPath,tabForPath} from './tab-routes';
import {PhoneTabBar,SharedTabBarHeight} from './PhoneTabScreen';
import {tabBarHeightEstimate} from './TabBar';

/** Wraps the stack's screens, so changing tabs cannot reload its name. */
export function WorkspaceTabShell({children,routePath}:{children:React.ReactNode;routePath?:string}) {
    const desktop=useIsDesktop();
    // One tree at every width: a window resized across the breakpoint keeps its open route and draft.
    return routePath===undefined
        ? <PathnameWorkspaceShell phone={!desktop}>{children}</PathnameWorkspaceShell>
        : <PhoneWorkspaceShell phone={!desktop} pathname={routePath}>{children}</PhoneWorkspaceShell>;
}

type WorkspaceShellProps={children:React.ReactNode;phone:boolean};

function PathnameWorkspaceShell({children,phone}:WorkspaceShellProps) {
    const pathname=usePathname();
    return <PhoneWorkspaceShell phone={phone} pathname={pathname}>{children}</PhoneWorkspaceShell>;
}

function PhoneWorkspaceShell({children,phone,pathname}:WorkspaceShellProps&{pathname:string}) {
    const active=useActiveCommunityId();
    const reset=useSyncExternalStore(subscribeClientReset,clientResetGeneration);
    const [scope,setScope]=useState<{relay:string;viewer:string;reset:number}|null>(null);
    useEffect(()=>{
        let cancelled=false;
        void Promise.all([loadBuzzIdentity(),getEffectiveRelayUrl()]).then(([identity,relay])=>{
            if(!cancelled) setScope(identity?{relay,viewer:identity.publicKey,reset}:null);
        }).catch(()=>undefined);
        return ()=>{cancelled=true;};
    },[reset]);
    const address=useMemo(()=>scope?.reset===reset
        ? surfaceAddress(scope.relay,scope.viewer,'/workspaces') : null,[scope,reset]);
    const list=useSurfaceSnapshot(address,isWorkspaceListView);
    useEffect(()=>{if(address)void mobileSurfaceCache.read(address,isWorkspaceListView).catch(()=>undefined);},[address]);
    const communities=useMemo(()=>list?.workspaces.map(workspaceRailItem)??[],[list]);
    const workspace=list?.workspaces.find(item=>item.id===active);
    const select=useCallback((id:string|null)=>{
        if(!id||!scope)return;
        void saveActiveCommunityId(scope.viewer,id);
        const tab=tabForPath(pathname)??'chats';
        router.replace({pathname:TAB_ROUTES[tab],params:tab==='settings'?{workspaceId:id}:{communityId:id}} as never);
    },[scope,pathname]);
    const root=isTabRootPath(pathname);
    const tab=tabForPath(pathname)??'chats';
    const {top,bottom}=useSafeAreaInsets();
    const {fontScale}=useWindowDimensions();
    const textSize=useTextSize();
    // Keep the active Workspace's board live so the Tasks badges show before Tasks is opened.
    useWorkBoard(active??'');
    const badge=useWorkBoardNeedsYouCount(active??undefined)>0;
    // Reserve the whole bar on the first frame; a measured height replaces it.
    // Hidden overlays measure zero; a tab root under a pushed page keeps its spacing.
    const [bar,setBar]=useState<number|null>(null);
    const barHeight=bar??tabBarHeightEstimate({textSize,fontScale,bottomInset:bottom,badge});
    return <BuzzCommunityShell communities={communities} activeCommunityId={active??null} onSelect={select}
        onAdd={()=>router.push('/beeline/community')} drawer={phone}>
        <YStack flex={1} minHeight={0}>
            <SharedTabBarHeight.Provider value={phone?barHeight:null}>
                {/* Reserve the resting and open-search headers before onLayout; a measured height replaces either. */}
                <TabHeaderHost workspaceName={workspace?.name??''} visible={root} host={phone} tab={tab}
                    restingHeight={top+HEIGHT.tabBar+TAB_HEADER_EDGE_HEIGHT} searchHeight={top+SEARCH_HEADER_HEIGHT+TAB_HEADER_EDGE_HEIGHT}>
                    {children}
                </TabHeaderHost>
            </SharedTabBarHeight.Provider>
            {/* One bar over the four tab roots: switching tabs never remounts it. */}
            {phone ? <YStack position="absolute" left={0} right={0} bottom={0} display={root?'flex':'none'}
                onLayout={event=>{const height=event.nativeEvent.layout.height;if(height>0)setBar(height);}} testID="shared-tab-bar">
                <PhoneTabBar active={tab}/>
            </YStack> : null}
        </YStack>
    </BuzzCommunityShell>;
}
