import React from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create } from 'react-test-renderer';
import { beforeEach, expect, it, vi } from 'vitest';

const appearance = vi.hoisted(() => ({name:'light_brass'}));
const workOperation=vi.hoisted(()=>vi.fn(async()=>undefined));
vi.mock('@/sync/transport/monolith-operation',()=>({monolithPhoneOperation:workOperation}));
vi.mock('@/ui/screens/tags/WorkAssigneePicker',()=>({WorkAvatar:(props:any)=>React.createElement('WorkAvatar',props),WorkAssigneePicker:(props:any)=>React.createElement('WorkAssigneePicker',props)}));
const loadWorkBoard=vi.hoisted(()=>vi.fn(async()=>undefined));
vi.mock('@/buzz/work-board-store',()=>({loadWorkBoard}));
vi.mock('@/ui/screens/tags/WorkMarks',()=>({WorkStateMark:'WorkStateMark'}));
vi.mock('@/components/buzz/RepositoryMark', () => ({ RepositoryMark: (props: any) => React.createElement('RepositoryMark', props) }));
vi.mock('tamagui', () => ({ ListItem: 'ListItem', XStack: 'XStack', YStack: 'YStack', useThemeName: () => appearance.name }));
vi.mock('lucide-react-native', () => ({ ArrowLeft: 'ArrowLeft', ArrowRight: 'ArrowRight', Users: 'Users', CornerDownRight: 'CornerDownRight', GitPullRequest: 'GitPullRequest', MoreHorizontal: 'MoreHorizontal' }));
vi.mock('@/ui/grammar', () => ({ Btn: 'Btn', Glyph: 'Glyph', T: 'T', SafeTop: 'SafeTop', HEIGHT: { control: 44 }, useTextSize: () => 'medium', useStep: () => (s: string) => ({ '2': 8 } as Record<string, number>)[s] ?? 0,
  SheetFrame: (props: any) => React.createElement('SheetFrame', props, props.children),
  typeStyle: (v:string) => ({lineHeight:v === 'title' ? 31 : 19}) }));
import { YStack as YStackForTest } from 'tamagui';
import { ThreadBar, ThreadTitleBlock, type ThreadHeaderData } from './ThreadHeader';

const byTestID = (tree: any, testID: string) => tree.root.findAll((node: any) => node.props?.testID === testID && typeof node.type === 'string');
const reconnect: ThreadHeaderData = {
  chatTag: '#beeline', title: 'Reconnect keeps place', state: 'review',
  prLine: '#4181 · Open · All 14 checks passed',
  objective: 'Keep the transcript still when the connection returns.',
};


beforeEach(() => { appearance.name='light_brass'; (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true; });

it('draws the title block: title, shared work-state glyph, PR and preserved quoted objective and brief link', () => {
  const openBrief = vi.fn(), openPr = vi.fn();
  let tree: any;
  act(() => { tree = create(<ThreadTitleBlock h={reconnect} openBrief={openBrief} openPr={openPr} />); });
  expect(byTestID(tree, 'thread-title')[0].findByType('T').props.children).toBe('Reconnect keeps place');
  expect(byTestID(tree, 'thread-status')).toHaveLength(0);
  expect(byTestID(tree, 'thread-status-dot')).toHaveLength(0);
  expect(tree.root.findByType('WorkStateMark').props.state).toBe('in-review');
  const pr = byTestID(tree, 'thread-pr')[0];
  expect(pr.findByType('T').props.children).toBe('#4181 · Open · All 14 checks passed');
  act(() => pr.props.onPress());
  expect(openPr).toHaveBeenCalledTimes(1);
  const brief = byTestID(tree, 'thread-brief')[0];
  expect(brief.findAllByType('T').map((node: any) => node.props.children)).toEqual([reconnect.objective, 'Read the brief']);
  act(() => brief.props.onPress());
  expect(openBrief).toHaveBeenCalledTimes(1);
  act(() => tree.unmount());
});

it('shows a quiet thread without a running count or PR, and its hollow idle ring', () => {
  let tree: any;
  act(() => { tree = create(<ThreadTitleBlock h={{ chatTag: '#beeline', title: 'Owed commands', state: 'idle' }} />); });
  expect(byTestID(tree, 'thread-status')).toHaveLength(0);
  expect(tree.root.findByType('WorkStateMark').props).toMatchObject({state: 'in-progress', idle: true});
  expect(byTestID(tree, 'thread-pr')).toHaveLength(0);
  expect(byTestID(tree, 'thread-brief')).toHaveLength(0);
  act(() => tree.unmount());
});

it('keeps the bar slim, and gives it the title with a work-state glyph once the block scrolls away', () => {
  const openChat = vi.fn(), openActions = vi.fn(), back = vi.fn();
  let tree: any;
  act(() => { tree = create(<ThreadBar h={{ ...reconnect, state: 'working' }} collapsed={false} back={back} openChat={openChat} openActions={openActions} />); });
  const chat = byTestID(tree, 'thread-chat-link')[0];
  expect(chat.props).toMatchObject({
    accessible: true, accessibilityRole: 'button', accessibilityLabel: 'Open chat #beeline',
    minWidth: 44,
  });
  // The chat row is one text line tall; the 44pt tap target comes from hit slop so no band sits above the title.
  expect(chat.props.minHeight).toBeUndefined();
  expect(19 + chat.props.hitSlop.top + chat.props.hitSlop.bottom).toBe(44);
  expect(chat.findByType('T').props.children).toBe('#beeline');
  expect(chat.findByType('T').props.color).toBe('secondary');
  expect(chat.findAllByType('Glyph')).toHaveLength(0);
  act(() => chat.props.onPress());
  expect(openChat).toHaveBeenCalledTimes(1);
  expect(byTestID(tree, 'thread-bar-title')).toHaveLength(0);
  act(() => byTestID(tree, 'corner-actions-menu')[0].props.onPress());
  expect(openActions).toHaveBeenCalledTimes(1);
  act(() => tree.update(<ThreadBar h={{ ...reconnect, state: 'working', workingAgentName: 'Ruby' }} collapsed back={back} openChat={openChat} openActions={openActions} />));
  const title = byTestID(tree, 'thread-bar-title')[0];
  expect(title.findByType('T').props.children).toBe('Reconnect keeps place');
  expect(title.findByType('Glyph').props.icon).toBe('CornerDownRight');
  expect(title.props.gap).toBe('2');
  expect(title.findByType('WorkStateMark').props).toMatchObject({state: 'in-progress', idle: false});
  // A long chat name must not starve the title: both stack and wrap, never a fixed-width chat link.
  const names = byTestID(tree, 'thread-bar-names')[0];
  expect(names.findAll((n: any) => n.props.testID === 'thread-chat-link' && typeof n.type === 'string')).toHaveLength(1);
  expect(names.findAll((n: any) => n.props.testID === 'thread-bar-title' && typeof n.type === 'string')).toHaveLength(1);
  expect(byTestID(tree, 'thread-chat-link')[0].props.flexShrink).not.toBe(0);
  expect(byTestID(tree, 'thread-chat-link')[0].findByType('T').props.flexShrink).toBe(1);
  expect(byTestID(tree, 'thread-bar-name')[0].props.flexShrink).toBe(1);
  expect(title.findByType('T').props.flexShrink).toBe(1);
  act(() => tree.unmount());
});

it.each([false, true])('expands the full header under the bar (desktop=%s)', desktop => {
  const expand = vi.fn();
  const h = { ...reconnect, state: 'working' as const, workingAgentName: 'Ruby' };
  let tree: any;
  act(() => { tree = create(<ThreadBar h={h} collapsed openChat={vi.fn()} expand={expand} desktop={desktop} />); });
  act(() => byTestID(tree, 'thread-bar-title')[0].props.onPress());
  expect(expand).toHaveBeenCalledTimes(1);
  act(() => tree.update(<ThreadBar h={h} collapsed openChat={vi.fn()} expand={expand} expanded={<ThreadTitleBlock h={h} />} desktop={desktop} />));
  act(() => byTestID(tree, 'corner-session-header')[0].props.onLayout({ nativeEvent: { layout: { y: 12, height: 48 } } }));
  expect(byTestID(tree, 'thread-header-overlay')[0].props).toMatchObject({ position: 'absolute', top: 60 });
  const rows = byTestID(tree, 'thread-bar-names')[0].children;
  expect(rows.map((row: { props: { testID: string } }) => row.props.testID)).toEqual(desktop
    ? ['thread-chat-link', 'thread-bar-title', 'thread-header-working']
    : ['thread-chat-link', 'thread-header-working']);
  if (desktop) expect(byTestID(tree, 'thread-bar-title')[0].props.opacity).toBe(0);
  expect(byTestID(tree, 'thread-title')[0].findByType('T').props.children).toBe('Reconnect keeps place');
  act(() => tree.unmount());
});

for (const repositoryHomepageIcon of ['https://example.com/v1/repository-icons/chat', undefined]) {
  it.each(['normal', 'collapsed', 'expanded'] as const)(`delegates the parent chat mark and fallback with icon ${repositoryHomepageIcon} in the %s bar`, mode => {
    let tree: any;
    act(() => { tree = create(<ThreadBar h={{...reconnect,repositoryHomepageIcon}} collapsed={mode !== 'normal'}
      expanded={mode === 'expanded' ? <ThreadTitleBlock h={reconnect} /> : undefined} openChat={vi.fn()} />); });
    expect(tree.root.findByType('RepositoryMark').props).toEqual({ homepageIconUrl: repositoryHomepageIcon, size: 28 });
    act(() => tree.unmount());
  });
}

for (const theme of ['light_stone', 'dark_stone']) {
  for (const [state, glyph, idle] of [['waiting', 'needs-you', false], ['working', 'in-progress', false], ['idle', 'in-progress', true]] as const) {
    it.each([
      { repositoryHomepageIcon: 'https://example.com/v1/repository-icons/chat' },
    ])(`keeps the chat image in the collapsed ${state} bar under ${theme}: %j`, (image) => {
      appearance.name = theme;
      let tree: any;
      act(() => { tree = create(<ThreadBar h={{ ...reconnect, ...image, state, workingAgentName: state === 'working' ? 'Ruby' : undefined }} collapsed back={() => {}} openChat={() => {}} />); });
      expect(tree.root.findByType('RepositoryMark').props).toMatchObject({
        homepageIconUrl: image.repositoryHomepageIcon, size: 28,
      });
      expect(byTestID(tree, 'chat-back')).toHaveLength(1);
      expect(byTestID(tree, 'thread-chat-link')[0].findByType('T').props.children).toBe(reconnect.chatTag);
      const title = byTestID(tree, 'thread-bar-title')[0];
      expect(title.findByType('T').props.children).toBe(reconnect.title);
      expect(title.findByType('WorkStateMark').props).toMatchObject({ state: glyph, idle });
      act(() => tree.unmount());
    });
  }
}

it('shows only a title-row assignee and opens the picker in a sheet',async()=>{
  const asker={pubkey:'ruby',kind:'agent' as const,name:'Ruby'},person={pubkey:'ada',kind:'human' as const,name:'Ada'};
  const workItem={id:'question',roomId:'thread',chatId:'chat',chatName:'Milo',threadName:'request-inbox',title:'Choose the next surface',state:'needs-you' as const,assignee:person,openedBy:asker,createdAt:1,updatedAt:2};
  let tree:any;await act(async()=>{tree=create(<ThreadTitleBlock h={{...reconnect,workItem,people:[asker,person]}}/>);});
  expect(byTestID(tree,'thread-work-metadata')).toHaveLength(0);
  expect(byTestID(tree,'thread-title-row')[0].findByProps({label:'Change assignee Ada'})).toBeTruthy();
  expect(tree.root.findAllByType('WorkAvatar').map((node:any)=>node.props.person.pubkey)).toEqual(['ada']);
  expect(tree.root.findByType('WorkAvatar').props.size).toBe(26);
  // The picker is a sheet outside the title block, closed until the assignee is tapped.
  expect(tree.root.findByType('SheetFrame').props.open).toBe(false);
  expect(byTestID(tree,'thread-title-block')[0].findAllByType('SheetFrame')).toHaveLength(0);
  await act(async()=>tree.root.findByProps({label:'Change assignee Ada'}).props.onPress());
  expect(tree.root.findByType('SheetFrame').props.open).toBe(true);
  expect(tree.root.findByType('WorkAssigneePicker').props.selectedId).toBe('ada');
  await act(async()=>tree.root.findByType('WorkAssigneePicker').props.onPick(asker));
  expect(tree.root.findByType('SheetFrame').props.open).toBe(false);
  expect(workOperation).toHaveBeenLastCalledWith('updateWorkItem',{id:'question',roomId:'thread',assigneeId:'ruby'});
  await act(async()=>tree.unmount());
});

for (const [state, glyph, idle] of [['waiting', 'needs-you', false], ['working', 'in-progress', false], ['idle', 'in-progress', true], ['review', 'in-review', false], ['archived', 'done', false]] as const) {
  it(`maps ${state} through the shared state graph in both headers`, () => {
    let tree: any;
    const h = { ...reconnect, state, workingAgentName: state === 'working' ? 'Ruby' : undefined };
    act(() => { tree = create(<><ThreadTitleBlock h={h}/><ThreadBar h={h} collapsed openChat={() => undefined}/></>); });
    expect(tree.root.findAllByType('WorkStateMark').map((node:any) => node.props)).toEqual([{state:glyph,idle},{state:glyph,idle}]);
    expect(byTestID(tree,'thread-title')[0].findByType('T').props.regular).toBe(state !== 'waiting');
    expect(byTestID(tree,'thread-objective')[0].props.v).toBe('meta');
    expect(byTestID(tree,'thread-objective')[0].props.numberOfLines).toBeUndefined();
    expect(byTestID(tree,'thread-title-block')[0].props.paddingHorizontal).toBe('4');
    act(() => tree.unmount());
  });
}

it('sets the state mark right after the thread name, centred on its line, with the arrow and assignee anchored to line 1', () => {
  const assignee = { pubkey: 'jb', kind: 'agent' as const, name: 'Jellybean' };
  const h: ThreadHeaderData = {
    ...reconnect,
    workItem: { id: 'w1', roomId: 'r1', chatId: 'c1', chatName: 'beeline', threadName: 'release-corner', title: 'release-corner', state: 'in-progress', assignee, openedBy: assignee, createdAt: 1, updatedAt: 2 },
  };
  let tree:any;
  act(()=>{tree=create(<><ThreadTitleBlock h={h}/><ThreadBar h={h} collapsed openChat={()=>{}}/></>);});
  expect(byTestID(tree,'thread-title-row')[0].props.alignItems).toBe('flex-start');
  expect(byTestID(tree,'thread-bar-title')[0].props.alignItems).toBe('flex-start');
  for (const [name, height, pad] of [['thread-title', 31, '1'], ['thread-bar-name', 19, '0.5']] as const) {
    const box = byTestID(tree, `${name}-state`)[0];
    expect(box.props).toMatchObject({height,alignItems:'center',justifyContent:'center'});
    expect(box.props.paddingTop).toBe(pad);
    const runs = byTestID(tree, name)[0].children.filter((child: any) => typeof child !== 'string');
    expect(runs.at(-1)).toBe(box.parent);
    expect(box.parent.children.at(-1)).toBe(box);
  }
  const titleArrowBox = byTestID(tree,'thread-arrow-box')[0];
  expect(titleArrowBox.props).toMatchObject({height:31,alignSelf:'flex-start',justifyContent:'center'});
  expect(titleArrowBox.props.paddingTop).toBeUndefined();
  expect(titleArrowBox.findByType('Glyph').props).toMatchObject({icon:'CornerDownRight',size:18,alignTo:'title'});
  const barArrowBox = byTestID(tree,'thread-bar-arrow-box')[0];
  expect(barArrowBox.props).toMatchObject({height:19,alignSelf:'flex-start',justifyContent:'center'});
  expect(barArrowBox.findByType('Glyph').props).toMatchObject({icon:'CornerDownRight',size:16,alignTo:'meta'});
  const assigneeBox = byTestID(tree,'thread-assignee-box')[0];
  expect(assigneeBox.props).toMatchObject({height:31,justifyContent:'center'});
  expect(assigneeBox.findByProps({label:'Change assignee Jellybean'}).props.hitSlop).toBe(10);
  act(()=>tree.unmount());
});
for (const theme of ['light_stone','dark_stone','light_brass','dark_brass']) {
  it(`uses a neutral quoted-objective rail under ${theme} only when Stone is selected`, () => {
    appearance.name=theme;let tree:any;
    act(()=>{tree=create(<ThreadTitleBlock h={reconnect} openBrief={()=>{}}/>);});
    expect(byTestID(tree,'thread-brief')[0].props.borderColor).toBe(theme.includes('stone')?'strongStroke':'needsYou');
    expect(byTestID(tree,'thread-objective')[0].props.numberOfLines).toBeUndefined();
    act(()=>tree.unmount());
  });
}

// 360pt frame - 32pt gutters - 18pt arrow - 18pt state - three 8pt gaps - 26pt avatar.
const phoneWidth = 360;
const phoneTitleWidth = phoneWidth - 32 - 18 - 18 - 3 * 8 - 26;
for (const [title, parts] of [
  ['grunt-analytics-dashboard', ['grunt-', 'analytics-', 'dashboard']],
  ['accept-provider-terms', ['accept-', 'provider-', 'terms']],
  ['accept-provider-terms-and-conditions', ['accept-', 'provider-', 'terms-', 'and-', 'conditions']],
  ['fix-login', ['fix-', 'login']],
  ['plain', ['plain']],
  ['-double--dash-', ['-', 'double-', '-', 'dash-']],
] as const) {
  it(`offers only hyphen boundaries at the phone's ${phoneTitleWidth}pt title width: ${title}`, () => {
    let tree:any;
    const assignee = {pubkey:'agent',kind:'agent' as const,name:'Agent'};
    const h = {...reconnect, title, workItem:{id:'work',roomId:'thread',chatId:'chat',chatName:'grunt',threadName:title,title,state:'needs-you' as const,assignee,openedBy:assignee,createdAt:1,updatedAt:1}};
    act(() => { tree = create(<YStackForTest width={phoneWidth}><ThreadTitleBlock h={h}/><ThreadBar h={h} collapsed openChat={()=>{}}/></YStackForTest>); });
    for (const id of ['thread-title', 'thread-bar-name']) {
      const name = byTestID(tree, id)[0];
      expect(name.props).toMatchObject({flexWrap:'wrap',flexShrink:1,minWidth:0,accessible:true,accessibilityLabel:title});
      const runs = name.findAllByType('T');
      expect(runs.map((run:any) => run.props.children)).toEqual(parts);
      expect(runs.map((run:any) => run.props.children).join('')).toBe(title);
      const tail = name.children.at(-1);
      expect(tail.props).toMatchObject({maxWidth:'100%',minWidth:0});
      expect(tail.children).toEqual([runs.at(-1), byTestID(tree, id + '-state')[0]]);
      expect(name.children.slice(0, -1)).toEqual(runs.slice(0, -1));
    }
    act(() => tree.unmount());
  });
}

// One state per thread: both headers draw the corner machine state and reason; a stored
// task state on the thread's work item (the retired second source) never overrides it.
it.each([
  ['idle', undefined, { state: 'in-progress', idle: true }],
  ['idle', 'backlog', { state: 'backlog', idle: false }],
  ['working', undefined, { state: 'in-progress', idle: false }],
  ['review', undefined, { state: 'in-review', idle: false }],
  ['archived', undefined, { state: 'done', idle: false }],
] as const)('draws %s (reason %s) from the machine in both headers over a planted stored Done', (state, reason, mark) => {
  const assignee = { pubkey: 'agent', kind: 'agent' as const, name: 'Agent' };
  const h: ThreadHeaderData = { ...reconnect, state, workingAgentName: state === 'working' ? 'Ruby' : undefined, ...(reason ? { reason } : {}),
    workItem: { id: 'thread', roomId: 'thread', chatId: 'chat', chatName: 'beeline', threadName: 'task', title: 'task',
      state: 'done', assignee, openedBy: assignee, createdAt: 1, updatedAt: 1 } };
  let tree: any;
  act(() => { tree = create(<><ThreadTitleBlock h={h}/><ThreadBar h={h} collapsed openChat={() => undefined}/></>); });
  expect(tree.root.findAllByType('WorkStateMark').map((node: any) => node.props)).toEqual([mark, mark]);
  act(() => tree.unmount());
});

it('says who the state names: the implementer working, the reviewer reviewing', () => {
  let tree: any;
  act(() => { tree = create(<ThreadBar h={{ ...reconnect, state: 'working', workingAgentName: 'Ruby' }} collapsed back={() => {}} openChat={() => {}} />); });
  expect(tree.root.findByProps({ testID: 'thread-header-working' }).props.children).toBe('Ruby is working');
  act(() => tree.update(<ThreadBar h={{ ...reconnect, state: 'working' }} collapsed back={() => {}} openChat={() => {}} />));
  expect(tree.root.findAllByProps({ testID: 'thread-header-working' })).toHaveLength(0);
  expect(byTestID(tree, 'thread-header-idle')[0].props.children).toBe('idle');
  expect(tree.root.findByType('WorkStateMark').props).toMatchObject({ state: 'in-progress', idle: true });
  act(() => tree.update(<ThreadBar h={{ ...reconnect, workingAgentName: 'Speedy' }} collapsed back={() => {}} openChat={() => {}} />));
  expect(tree.root.findByProps({ testID: 'thread-header-working' }).props.children).toBe('Speedy is reviewing');
  act(() => tree.update(<ThreadBar h={{ ...reconnect, state: 'idle', activityState: 'working', workingAgentName: 'Crayon' }} collapsed back={() => {}} openChat={() => {}} />));
  expect(tree.root.findByProps({ testID: 'thread-header-working' }).props.children).toBe('Crayon is working');
  expect(tree.root.findByType('WorkStateMark').props).toMatchObject({ state: 'in-progress', idle: false });
  act(() => tree.update(<ThreadBar h={reconnect} collapsed back={() => {}} openChat={() => {}} />));
  expect(tree.root.findAllByProps({ testID: 'thread-header-working' })).toHaveLength(0);
  act(() => tree.unmount());
});
