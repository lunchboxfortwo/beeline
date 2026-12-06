import React,{useEffect} from 'react';
// @ts-expect-error Renderer declarations are absent in this workspace.
import {act,create} from 'react-test-renderer';
import {afterEach,beforeEach,expect,it,vi} from 'vitest';

const f=vi.hoisted(()=>({path:'/beeline/people',desktop:false,titleRenders:0,bottom:0,fontScale:1,tasks:0,board:vi.fn(),identity:vi.fn(),read:vi.fn(),replace:vi.fn(),usePathname:vi.fn()}));
vi.mock('react-native',()=>({Platform:{OS:'ios',select:(choices:any)=>choices.ios??choices.default},useWindowDimensions:()=>({width:390,height:844,scale:3,fontScale:f.fontScale})}));
vi.mock('tamagui',async()=> (await import('@/ui/screens/transcript/grammar-hosts.test-support')).tamaguiHosts());
vi.mock('lucide-react-native',async()=> (await import('@/ui/screens/transcript/grammar-hosts.test-support')).lucideHosts());
vi.mock('react-native-safe-area-context',()=>({useSafeAreaInsets:()=>({top:24,right:0,bottom:f.bottom,left:0})}));
vi.mock('expo-router',()=>({usePathname:f.usePathname,router:{replace:f.replace,push:vi.fn()}}));
vi.mock('@/utils/responsive',()=>({useIsDesktop:()=>f.desktop}));
vi.mock('@/buzz/use-active-community',()=>({useActiveCommunityId:()=> 'ws'}));
vi.mock('@/buzz/work-board-store',()=>({useWorkBoard:f.board,useWorkBoardNeedsYouCount:()=>f.tasks}));
vi.mock('@/auth/buzz-identity-storage',()=>({loadBuzzIdentity:f.identity,getEffectiveRelayUrl:async()=> 'https://test.invalid'}));
vi.mock('@/buzz/surface-storage',()=>({mobileSurfaceCache:{read:f.read},surfaceAddress:()=> 'workspaces'}));
vi.mock('@/buzz/use-shared-surface',()=>({useSurfaceSnapshot:()=>({workspaces:[{id:'ws',name:'Tubing Crew'}]})}));
vi.mock('@/ui/grammar',async()=>{
    const actual=await vi.importActual<any>('@/ui/grammar');
    return {...actual,T:(props:any)=>{if(props.children==='Tubing Crew')f.titleRenders++;return React.createElement('Text',props,props.children);}};
});

import {WorkspaceTabShell} from './WorkspaceTabShell';
import {TabHeader} from './TabHeader';
import {PhoneTabScreen,SharedTabBarHeight,SharedTabHeaderHeight} from './PhoneTabScreen';
import {ChatListHeader} from '@/ui/screens/chats/ChatListHeader';
import {SafeTop} from '@/ui/grammar';
import {BuzzCommunityShell} from '@/components/buzz/CommunityRail';

let tree:any;
beforeEach(()=>{(globalThis as any).IS_REACT_ACT_ENVIRONMENT=true;f.path='/beeline/people';f.desktop=false;f.titleRenders=0;f.bottom=0;f.fontScale=1;f.tasks=0;
    f.usePathname.mockReset().mockImplementation(()=>f.path);
    f.identity.mockReset().mockResolvedValue({publicKey:'viewer'});f.read.mockReset().mockResolvedValue(null);});
afterEach(()=>{if(tree)act(()=>tree.unmount());tree=undefined;});
function Tab({label}:{label:string}){return <><TabHeader workspaceName={label} scrolled={false}/><span>{label}</span></>;}
const app=(label:string)=><WorkspaceTabShell><Tab key={f.path} label={label}/></WorkspaceTabShell>;

function headerDisplay() {
    let node=tree.root.findByType(SafeTop).parent;
    while(node && node.props.display===undefined)node=node.parent;
    return node?.props.display;
}

it.each([
    '/', '/index', '/beeline', '/beeline/', '/beeline/index',
    ...['channels','tray','people','settings'].flatMap(tab=>[
        `/beeline/${tab}`, `/beeline/${tab}/`, `/beeline/${tab}/index`, `/beeline/${tab}/index/`,
    ]),
])('shows the pinned header and safe area on the phone tab root %s',async(path)=>{
    f.path=path;
    await act(async()=>{tree=create(app('Workspace'));});
    expect(headerDisplay()).toBe('flex');
    expect(tree.root.findByType(SafeTop).findByType('YStack').props.height).toBe(24);
});

it('shows the header on cold launch and when returning to Chats after every other tab',async()=>{
    f.path='/';
    await act(async()=>{tree=create(app('Workspace'));});
    expect(headerDisplay()).toBe('flex');
    for(const path of ['/beeline/tray','/beeline/channels','/beeline/people','/beeline/channels','/beeline/settings','/beeline/channels','/']){
        f.path=path;await act(async()=>tree.update(app('Workspace')));
        expect(headerDisplay()).toBe('flex');
    }
});

it('keeps Chats controls above its list and connected on the saved-session landing',async()=>{
    f.path='/';
    const onNew=vi.fn();const onSearch=vi.fn();
    await act(async()=>{tree=create(<WorkspaceTabShell>
        <TabHeader workspaceName="Workspace" scrolled={false} onNew={onNew}
            search={{open:false,query:'',chips:[]}} onSearch={onSearch}/>
        <span>Chat list</span>
    </WorkspaceTabShell>);});
    expect(headerDisplay()).toBe('flex');
    const header=tree.root.findByType(ChatListHeader);
    expect(header.props.workspaceName).toBe('Tubing Crew');
    const control=(id:string)=>tree.root.find((node:any)=>typeof node.type==='string'&&node.props.testID===id);
    act(()=>control('room-search-open').props.onPress());
    expect(onSearch).toHaveBeenCalledWith({open:true,query:'',chips:[]});
    act(()=>control('new-chat').props.onPress());
    expect(onNew).toHaveBeenCalledOnce();
    expect(tree.root.findByType('span').props.children).toBe('Chat list');
});

it.each(['/beeline/chat/room','/beeline/settings/workbench','/beeline/members','/beeline/community','/artifact-viewer'])
('leaves the screen header in charge on %s',async(path)=>{
    f.path=path;
    await act(async()=>{tree=create(app('Workspace'));});
    expect(headerDisplay()).toBe('none');
});

it('keeps one named header across tab mounts, with no placeholder or repeated cache reads',async()=>{
    await act(async()=>{tree=create(app('Workspace'));});
    const button=tree.root.find((node:any)=>typeof node.type==='string'&&node.props.testID==='workspace-switcher');
    const times:number[]=[];
    for(let i=0;i<40;i++){
        f.path=['/beeline/channels','/beeline/tray','/beeline/people','/beeline/settings'][i%4]!;
        const start=performance.now();await act(async()=>tree.update(app('Workspace')));times.push(performance.now()-start);
        expect(tree.root.find((node:any)=>typeof node.type==='string'&&node.props.testID==='workspace-switcher')).toBe(button);
        expect(tree.root.findAll((node:any)=>node.type==='Text'&&node.props.children==='Workspace')).toHaveLength(0);
    }
    expect(f.titleRenders).toBe(1);expect(f.identity).toHaveBeenCalledTimes(1);expect(f.read).toHaveBeenCalledTimes(1);
    expect(Math.max(...times)).toBeLessThan(150);
    console.log(`Persistent workspace header: 40 tab changes; title renders=${f.titleRenders}; cache reads=${f.read.mock.calls.length}; max=${Math.max(...times).toFixed(2)}ms (renderer, budget 150ms)`);
    await act(async()=>button.props.onPress());
    expect(tree.root.findAll((node:any)=>typeof node.type==='string'&&node.props.testID==='community-drawer-overlay')).toHaveLength(1);
});

it('keeps one tab bar mounted across the four tabs and hides it over a pushed chat',async()=>{
    const render=(routePath:string)=><WorkspaceTabShell routePath={routePath}><span>{routePath}</span></WorkspaceTabShell>;
    await act(async()=>{tree=create(render('/index'));});
    const bar=()=>tree.root.find((node:any)=>typeof node.type==='string'&&node.props.testID==='shared-tab-bar');
    const tabs=bar().find((node:any)=>typeof node.type==='string'&&node.props.testID==='tab-bar');
    for(const [path,active] of [['/index','chats'],['/beeline/tray','tags'],['/beeline/people','people'],['/beeline/settings/index','settings'],['/beeline/channels','chats']] as const){
        await act(async()=>tree.update(render('/beeline/chat/[channelId]')));
        expect(bar().props.display).toBe('none');
        expect(byTestID('shared-tab-header').props.display).toBe('none');
        await act(async()=>tree.update(render(path)));
        expect(bar().find((node:any)=>typeof node.type==='string'&&node.props.testID==='tab-bar')).toBe(tabs);
        expect(bar().props.display).toBe('flex');
        expect(byTestID('shared-tab-header').props.display).toBe('flex');
        expect(tabs.props.value).toBe(active);
    }
});

it('overlays the header and retains its last positive height across a push',async()=>{
    let mounts=0;
    function Stack(){
        useEffect(()=>{mounts++;},[]);
        return <span>{React.useContext(SharedTabHeaderHeight)}</span>;
    }
    const render=()=><WorkspaceTabShell><Stack/></WorkspaceTabShell>;
    await act(async()=>{tree=create(render());});
    const header=tree.root.find((node:any)=>typeof node.type==='string'&&node.props.testID==='shared-tab-header');
    expect(header.props).toMatchObject({position:'absolute',top:0,left:0,right:0,zIndex:1,collapsable:false});
    expect(tree.root.findByType('span').props.children).toBe(24+52+1);
    act(()=>header.props.onLayout({nativeEvent:{layout:{height:118}}}));
    expect(tree.root.findByType('span').props.children).toBe(118);
    f.path='/beeline/chat/room';await act(async()=>tree.update(render()));
    expect(header.props.display).toBe('none');
    act(()=>header.props.onLayout({nativeEvent:{layout:{height:0}}}));
    f.path='/beeline/people';await act(async()=>tree.update(render()));
    expect(header.props.display).toBe('flex');
    expect(tree.root.findByType('span').props.children).toBe(118);
    expect(mounts).toBe(1);
});

it('keeps the tab route, draft and measured chrome when the viewport changes between phone and desktop',async()=>{
    let mounts=0;
    function Route(){
        const [draft,setDraft]=React.useState('');
        useEffect(()=>{mounts++;},[]);
        return <input value={draft} onChange={event=>setDraft(event.target.value)}/>;
    }
    const render=()=><WorkspaceTabShell routePath="/index"><PhoneTabScreen route={{name:'index'}}>
        <BuzzCommunityShell communities={[]} activeCommunityId={null} onSelect={()=>undefined} onAdd={()=>undefined}>
            <Route/><Spaces label="Workspace"/>
        </BuzzCommunityShell>
    </PhoneTabScreen></WorkspaceTabShell>;
    await act(async()=>{tree=create(render());});
    act(()=>tree.root.findByType('input').props.onChange({target:{value:'Unsent draft'}}));
    act(()=>{
        byTestID('shared-tab-header').props.onLayout({nativeEvent:{layout:{height:89}}});
        byTestID('shared-tab-bar').props.onLayout({nativeEvent:{layout:{height:91}}});
    });
    for(const desktop of [true,false,true]){
        f.desktop=desktop;await act(async()=>tree.update(render()));
        expect(mounts).toBe(1);
        expect(tree.root.findByType('input').props.value).toBe('Unsent draft');
        expect(tree.root.findAll((node:any)=>typeof node.type==='string'&&node.props.testID==='tab-bar')).toHaveLength(desktop?0:1);
        expect(spaces()).toBe(desktop?'null/null':'89/91');
    }
});

it('keeps the existing desktop shell and memoizes its workspace title across controls',()=>{
    f.desktop=true;
    act(()=>{tree=create(<WorkspaceTabShell><span>Desktop sidebar</span></WorkspaceTabShell>);});
    expect(tree.root.findAllByType(ChatListHeader)).toHaveLength(0);
    act(()=>tree.update(<ChatListHeader workspaceName="Tubing Crew" onWorkspace={()=>undefined}/>));
    for(let i=0;i<40;i++)act(()=>tree.update(<ChatListHeader workspaceName="Tubing Crew" onWorkspace={()=>undefined} onNew={()=>undefined}/>));
    expect(f.titleRenders).toBe(1);
});

it('records the previous per-tab header mounts and placeholder renders for comparison',()=>{
    for(let i=0;i<4;i++){
        act(()=>{tree=create(<TabHeader workspaceName="Workspace" scrolled={false}/>);});
        act(()=>tree.update(<TabHeader workspaceName="Tubing Crew" scrolled={false}/>));
        act(()=>tree.unmount());tree=undefined;
    }
    expect(f.titleRenders).toBe(4);
    console.log('Previous workspace header: 4 tab mounts; 4 placeholder paints; 4 resolved title renders');
});

function Spaces({label,search}:{label:string;search?:{open:boolean;query:string;chips:never[]}}){
    return <><TabHeader workspaceName={label} scrolled={false} {...(search?{search,onSearch:()=>undefined}:{})}/>
        <span id="spaces">{`${React.useContext(SharedTabHeaderHeight)}/${React.useContext(SharedTabBarHeight)}`}</span></>;
}
const spaces=()=>tree.root.find((node:any)=>node.type==="span"&&node.props.id==="spaces").props.children as string;
const byTestID=(id:string)=>tree.root.find((node:any)=>typeof node.type==='string'&&node.props.testID===id);

it.each([
    // Separator, the list's 8 px padding, the tab's 8 px padding around glyph, gap and label, and the home indicator.
    [{bottom:0,fontScale:1,tasks:0},1+16+8+4+20+4+19+8],
    [{bottom:34,fontScale:1,tasks:0},1+16+8+4+20+4+19+8+34],
    // Largest native label (1.3 x 19) under a count pill outgrows the 52 px minimum.
    [{bottom:34,fontScale:2,tasks:3},1+16+Math.ceil(8+4+24+4+19*1.3+8)+34],
])('reserves the whole tab bar on the first frame, before it is measured (%o)',async(state,expected)=>{
    Object.assign(f,state);
    await act(async()=>{tree=create(<WorkspaceTabShell><Spaces label="Workspace"/></WorkspaceTabShell>);});
    expect(spaces().split('/')[1]).toBe(String(expected));
    // A measured bar (zoom, rotation, a wrapped label) still wins; a hidden bar's zero does not.
    act(()=>byTestID('shared-tab-bar').props.onLayout({nativeEvent:{layout:{height:expected+7}}}));
    expect(spaces().split('/')[1]).toBe(String(expected+7));
    act(()=>byTestID('shared-tab-bar').props.onLayout({nativeEvent:{layout:{height:0}}}));
    expect(spaces().split('/')[1]).toBe(String(expected+7));
});

it('keeps an open Chats search height out of other tabs and collapsed Chats',async()=>{
    const closed={open:false,query:'',chips:[] as never[]};const open={...closed,open:true};
    const render=(search?:typeof closed)=><WorkspaceTabShell><Spaces label="Workspace" search={search}/></WorkspaceTabShell>;
    const header=()=>Number(spaces().split('/')[0]);
    const measure=(height:number)=>act(()=>byTestID('shared-tab-header').props.onLayout({nativeEvent:{layout:{height}}}));
    f.path='/beeline/channels';
    await act(async()=>{tree=create(render(closed));});
    expect(header()).toBe(24+52+1);
    measure(78);
    await act(async()=>tree.update(render(open)));
    measure(150);
    expect(header()).toBe(150);
    // Another tab starts at its own resting height, not the taller search header.
    f.path='/beeline/people';await act(async()=>tree.update(render()));
    expect(header()).toBe(24+52+1);
    measure(77);
    // Back on Chats with search closed: its own collapsed height on the first frame.
    f.path='/beeline/channels';await act(async()=>tree.update(render(closed)));
    expect(header()).toBe(78);
    await act(async()=>tree.update(render(open)));
    expect(header()).toBe(150);
    f.path='/beeline/people';await act(async()=>tree.update(render()));
    expect(header()).toBe(77);
});

const canvasOf=(node:any)=>node.props.backgroundColor;

it('paints the shared header and both Chats header states on opaque canvas',async()=>{
    const closed={open:false,query:'',chips:[] as never[]};
    const render=(search:typeof closed)=><WorkspaceTabShell><Spaces label="Workspace" search={search}/></WorkspaceTabShell>;
    f.path='/beeline/channels';
    await act(async()=>{tree=create(render(closed));});
    expect(canvasOf(byTestID('shared-tab-header'))).toBe('canvas');
    expect(canvasOf(byTestID('chat-list-header'))).toBe('canvas');
    await act(async()=>tree.update(render({...closed,open:true})));
    expect(canvasOf(byTestID('shared-tab-header'))).toBe('canvas');
    expect(canvasOf(byTestID('header-search'))).toBe('canvas');
});

it.each([
    [{fontScale:1,textSize:'medium'}],
    [{fontScale:2,textSize:'large'}],
] as const)('reserves the open search header in the commit that opens it, before it is measured (%o)',async({fontScale,textSize})=>{
    f.fontScale=fontScale;
    const {TextSizeContext}=await import('@/ui/grammar');
    const closed={open:false,query:'',chips:[] as never[]};const open={...closed,open:true};
    const render=(search:typeof closed)=><TextSizeContext.Provider value={textSize}>
        <WorkspaceTabShell><Spaces label="Workspace" search={search}/></WorkspaceTabShell></TextSizeContext.Provider>;
    const header=()=>Number(spaces().split('/')[0]);
    f.path='/beeline/channels';
    await act(async()=>{tree=create(render(closed));});
    act(()=>byTestID('shared-tab-header').props.onLayout({nativeEvent:{layout:{height:24+52+1}}}));
    // Safe area, 8 px padding, the 44 px field row, 8 px gap, the 44 px chip row, 8 px padding, edge.
    await act(async()=>tree.update(render(open)));
    expect(header()).toBe(24+8+44+8+44+8+1);
    expect(byTestID('header-search').findByProps({testID:'room-search-input'}).parent.props.height).toBe(44);
    // The measurement agrees, so onLayout changes nothing.
    act(()=>byTestID('shared-tab-header').props.onLayout({nativeEvent:{layout:{height:24+112+1}}}));
    expect(header()).toBe(24+112+1);
    await act(async()=>tree.update(render(closed)));
    expect(header()).toBe(24+52+1);
    // No search height leaks into another tab.
    f.path='/beeline/people';await act(async()=>tree.update(<TextSizeContext.Provider value={textSize}>
        <WorkspaceTabShell><Spaces label="Workspace"/></WorkspaceTabShell></TextSizeContext.Provider>));
    expect(header()).toBe(24+52+1);
});

it('keeps the Chats header on the Chats page under a pushed chat and through the back-out',async()=>{
    const onAction=()=>undefined;
    const search={open:false,query:'',chips:[]};
    const chats=<PhoneTabScreen route={{name:'beeline/channels'}}>
        <><TabHeader workspaceName="Workspace" scrolled onNew={onAction} search={search} onSearch={onAction}/>
            <span id="first-row">Row</span></>
    </PhoneTabScreen>;
    const commits:Array<[boolean,string,string]>=[];
    const sample=(_id:string,phase:string)=>{
        if(phase==='mount')return;
        const chat=tree.root.findAllByProps({id:'chat-screen'}).length>0;
        commits.push([chat,byTestID('shared-tab-header').props.display,byTestID('shared-tab-bar').props.display]);
    };
    const render=(chat=false)=><React.Profiler id="workspace" onRender={sample}>
        <WorkspaceTabShell routePath={chat?'/beeline/chat/[channelId]':'/beeline/channels'}>
            {chats}
            {chat&&<span id="chat-screen">Chat</span>}
        </WorkspaceTabShell>
    </React.Profiler>;
    f.path='/beeline/channels';
    await act(async()=>{tree=create(render());});
    act(()=>byTestID('shared-tab-header').props.onLayout({nativeEvent:{layout:{height:77}}}));
    const space=()=>byTestID('tab-header-space');
    const inSpace=()=>space().findAll((node:any)=>typeof node.type==='string'&&node.props.testID==='workspace-switcher');
    expect(space().props.height).toBe(77);
    expect(inSpace()).toHaveLength(0);
    expect(byTestID('shared-tab-header').props.display).toBe('flex');
    // A chat pushed over Chats: the overlay hides and the page carries the same header in its space.
    commits.length=0;
    await act(async()=>tree.update(render(true)));
    expect(commits).toEqual([[true,'none','none']]);
    expect(byTestID('shared-tab-header').props.display).toBe('none');
    expect(space().props).toMatchObject({height:77,backgroundColor:'canvas',pointerEvents:'none'});
    expect(inSpace()).toHaveLength(1);
    expect(space().findByType(ChatListHeader).props.workspaceName).toBe('Tubing Crew');
    expect(space().findByProps({testID:'tab-header-edge'}).props.borderColor).toBe('stroke');
    // Back on Chats: one commit swaps the page's copy for the overlay at the same height.
    commits.length=0;
    f.path='/beeline/chat/room';await act(async()=>tree.update(render()));
    expect(commits).toEqual([[false,'flex','flex']]);
    expect(f.usePathname).not.toHaveBeenCalled();
    expect(byTestID('shared-tab-header').props.display).toBe('flex');
    expect(inSpace()).toHaveLength(0);
    expect(space().props.height).toBe(77);
    expect(tree.root.findAllByType(SafeTop)).toHaveLength(1);
});
