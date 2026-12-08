import { createRoomTranscriptStore } from '@/buzz/room-transcript-store';
import React from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create } from 'react-test-renderer';
import { expect, it, vi } from 'vitest';
import { readRoomViewMessage, type RoomViewMessage } from '@beeline/api-contract/phone';
import { SYSTEM_IDENTITY_PUBKEY } from '@/buzz/system-identity';
import { displayRoomMessage, type ChatDisplayMessage } from '@/buzz/room-view-presentation';

vi.mock('react-native', () => ({ View: 'View', Text: 'Text', Pressable: 'Pressable' }));
vi.mock('tamagui', async () => (await import('@/ui/screens/transcript/grammar-hosts.test-support')).tamaguiHosts());
vi.mock('lucide-react-native', async () => (await import('@/ui/screens/transcript/grammar-hosts.test-support')).lucideHosts());
vi.mock('@/ui/grammar', () => ({
  SheetFrame: 'SheetFrame', SheetRow: 'SheetRow', T: 'Text', Copy: 'Text', TypedView: 'View', Inked: 'Pressable', Btn: 'Button', Glyph: 'Glyph',
  HEIGHT: { control: 44, row: 44 }, STEP: { '2': 8 },
}));
vi.mock('./Ledger', () => ({ ledgerEntryRhythm: () => ({}), LedgerSystemLine: ({ id, text }: any) => React.createElement('Text', { testID: `system-line-${id}` }, text),
  LedgerEntryFrame: ({ children, testID }: any) => React.createElement('View', { testID }, children) }));
vi.mock('./Ledger-styles', () => ({ settledAgentProseStyle: () => ({}) }));
vi.mock('./MonoMarkdown', () => ({ MonoMarkdown: () => null }));
vi.mock('@/components/buzz/IdentityMark', () => ({ IdentityMark: () => null }));
vi.mock('@/components/buzz/GitHubMark', () => ({ GitHubMark: () => null }));
vi.mock('./ChevronGlyph', () => ({ ChevronGlyph: () => null, CHEVRON_ROW_SIZE: 14 }));
vi.mock('./IndexRow', () => ({
  InlineRow: ({ children }: any) => <>{children}</>,
  ContentTarget: ({ children }: any) => <>{children}</>,
  TranscriptNavigationRow: ({ children, primary, trailing, testID }: any) => React.createElement('Pressable', {
    testID, onPress: primary?.onPress ?? trailing?.onPress,
  }, children),
}));

import { foldPrLifecycleRuns } from '@/buzz/pr-lifecycle';
import { foldPillRuns, isPillMessage } from '@/buzz/transcript-pills';
import { pillItems, TranscriptPills } from './TranscriptPills';
import { PillRow, runCountLabel } from '@/ui/screens/transcript/PillRow';

it.each(['message', 'reply'] as const)('renders an addressed %s with the recorded sender, recipient and text', kind => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const resolve = (id: string, name: string) => ({ kind: 'agent' as const, seed: id, name });
  const message: ChatDisplayMessage = {
    id: 'addressed', text: 'Please review the phone layout', isUser: false, timestamp: 1_800_000_000,
    pubkey: 'ruby', authorIdentity: { pubkey: 'ruby', name: 'Ruby', kind: 'agent' },
    agentCommand: { kind, recipient: { id: 'claude', name: 'Claude', handle: 'claude', kind: 'agent' },
      text: 'Please review the phone layout', ...(kind === 'reply' ? { placeName: 'apm' } : {}) },
  };
  let tree: any;
  act(() => { tree = create(<TranscriptPills run={[message]} resolve={resolve} />); });
  const [item] = tree.root.findByType(PillRow).props.items;
  expect(item).toMatchObject({ id: 'addressed', system: false,
    from: { seed: 'ruby', name: 'Ruby' }, to: { seed: 'claude', name: 'Claude' },
    ...(kind === 'reply' ? { placeName: 'apm' } : {}) });
  expect(item.body.props.markdown).toBe('Please review the phone layout');
  act(() => tree.unmount());
});

it('cross-quote-1 opens an agent blocker as a pill with a link to the quoted thread', () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const ruby = { pubkey: 'a'.repeat(64), kind: 'agent' as const, name: 'Ruby' };
  const jellybean = { pubkey: 'b'.repeat(64), kind: 'agent' as const, name: 'Jellybean' };
  const id = '3'.repeat(64), original = '2'.repeat(64);
  const chat = '11938000-0000-4000-8000-000000000001';
  const thread = '11938000-0000-4000-8000-000000000003';
  const text = 'Blocked while the signing service is unavailable.';
  const dto: RoomViewMessage = {
    id, presentation: 'message', author: jellybean, text, createdAt: 1_800_000_000,
    reference: { channelId: chat, eventId: id, rootId: id },
    reply: { channelId: chat, eventId: original, rootId: original },
    replyPreview: { roomId: thread, author: ruby, text: 'Confirm the signed build is ready.' },
    agentCommand: { kind: 'reply', recipient: { id: ruby.pubkey, name: ruby.name, kind: 'agent' }, text },
  };
  const message = displayRoomMessage(readRoomViewMessage(dto)!, 'reader');
  const resolve = (seed: string, name: string) => ({ kind: 'agent' as const, seed, name });
  const onOpenSource = vi.fn();
  expect(isPillMessage(message)).toBe(true);
  let tree: any;
  act(() => { tree = create(<TranscriptPills run={[message]} resolve={resolve} onOpenSource={onOpenSource} />); });
  const find = (testID: string) => tree.root.findAllByProps({ testID }).at(-1);
  expect(find(`reply-reference-${id}`)).toBeUndefined();
  act(() => find('agent-pill').props.onPress());
  const quote = find(`reply-reference-${id}`);
  const quoteText = quote.findAllByType('Text').flatMap((node: any) => node.props.children).join('');
  expect(quoteText).toBe('↳ Ruby · Confirm the signed build is ready.');
  expect(find(`pill-message-${id}`).props.markdown).toBe(text);
  act(() => quote.props.onPress({ stopPropagation: vi.fn() }));
  expect(onOpenSource).toHaveBeenCalledWith(thread, original);
  act(() => tree.unmount());
});

it('folds agent messages, stops and system notices in a row into one PillRow pill, in send order, and a human message ends it', () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const resolve = (id: string, name: string, kind?: 'agent' | 'human') => ({ kind: kind ?? 'agent', seed: id, name });
  const base = (id: string, fields: Partial<ChatDisplayMessage>): ChatDisplayMessage =>
    ({ id, text: id, isUser: false, timestamp: 1_800_000_000, ...fields });
  const say = (id: string, from: string, to: string) => base(id, { pubkey: from, authorIdentity: { pubkey: from, name: from, kind: 'agent' },
    agentCommand: { kind: 'message', recipient: { id: to, name: to, kind: 'agent' }, text: id } });
  const stop = (id: string, by: string, kind: 'person' | 'agent', whom: string) => base(id, { isSystemNotice: true, pubkey: by,
    systemEvent: { kind: 'turn-cancelled', subject: { kind, id: by, name: by }, verb: 'stopped', object: { text: whom, id: whom } } });
  const rows = foldPillRuns([
    say('m1', 'ruby', 'claude'), stop('s1', 'ruby', 'agent', 'claude'), say('m2', 'claude', 'ruby'),
    stop('s2', 'owner', 'person', 'ruby'),
    say('m3', 'ruby', 'jelly'), say('m4', 'jelly', 'ruby'),
    base('joined', { isSystemNotice: true, text: 'Nerd joined' }),
    base('human', { pubkey: 'owner', text: 'Hold on' }),
    say('m5', 'ruby', 'nerd'),
  ]);
  expect(rows.map(row => [row.id, row.pillRun?.map(entry => entry.id) ?? null])).toEqual([
    ['m1', ['m1', 's1', 'm2', 's2', 'm3', 'm4', 'joined']], ['human', null], ['m5', null]]);
  const items = pillItems(rows[0]!.pillRun!, resolve, {});
  expect(items.map(item => [item.id, item.system, item.run?.map(entry => entry.id) ?? null])).toEqual([
    ['m1', false, ['m1', 's1', 'm2', 's2', 'm3', 'm4', 'joined']]]);
  const entries = items[0]!.run!;
  expect(entries[1]).toMatchObject({ stop: true, from: { seed: 'ruby' }, to: { seed: 'claude' } });
  expect(entries[3]).toMatchObject({ stop: true, from: { kind: 'human', seed: 'owner' }, to: { seed: 'ruby' } });
  expect(entries[6]).toMatchObject({ system: true, from: { kind: 'system', name: 'Beeline' } });
  // Every opened pill reads as a run row: the heading names the recipient, so the body drops the @mention and reads quieter.
  expect(entries[0]!.body).toMatchObject({ props: { markdown: 'm1', color: 'secondary' } });
  expect(pillItems([say('m5', 'ruby', 'nerd')], resolve, {})[0]!.body).toMatchObject({ props: { markdown: 'm5', color: 'secondary' } });
  let tree: any;
  act(() => { tree = create(<TranscriptPills run={rows[0]!.pillRun!} resolve={resolve} />); });
  expect(tree.root.findByType(PillRow).props.items.map((item: any) => item.id)).toEqual(['m1']);
  act(() => tree.unmount());
});

it('folds consecutive person stops into one pill that opens in send order', () => {
  const resolve = (id: string, name: string, kind?: 'agent' | 'human') => ({ kind: kind ?? 'agent', seed: id, name });
  const base = (id: string, fields: Partial<ChatDisplayMessage>): ChatDisplayMessage =>
    ({ id, text: id, isUser: false, timestamp: 1_800_000_000, ...fields });
  const personStop = (id: string, whom: string) => base(id, { isSystemNotice: true, pubkey: 'owner',
    systemEvent: { kind: 'turn-cancelled', subject: { kind: 'person', id: 'owner', name: 'owner' }, verb: 'stopped', object: { text: whom, id: whom } } });
  const items = pillItems([personStop('s1', 'ruby'), personStop('s2', 'claude')], resolve, {});
  expect(items.map(item => [item.id, item.system, item.run?.map(entry => entry.id) ?? null])).toEqual([
    ['s1', true, ['s1', 's2']]]);
  expect(items[0]!.run![0]).toMatchObject({ stop: true, from: { kind: 'human', seed: 'owner' }, to: { seed: 'ruby' } });
});

it('MERGE-ROWS-1 folds a run of merges into one pill that counts them and opens every stored event and destination', () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const events: ChatDisplayMessage[] = Array.from({ length: 14 }, (_, index) => ({
    id: `merge-${index}`, text: `Merged change ${index}`, timestamp: 1_800_000_000 + index * 60,
    isUser: false, isSystemNotice: true,
    systemEvent: { subject: { kind: 'github', name: 'GitHub' },
      verb: 'merged pull request', object: { text: `Change ${index}`, url: `https://github.com/Beeline-Work/beeline/pull/${4200 + index}` } },
  }));
  const rows = foldPillRuns(foldPrLifecycleRuns(events));
  expect(rows).toHaveLength(1);
  const openUrl = vi.fn();
  let tree: any;
  act(() => { tree = create(<TranscriptPills run={rows[0]!.pillRun ?? [rows[0]!]}
    resolve={() => ({ kind: 'system', name: 'Beeline' })} onOpenUrl={openUrl} />); });
  // No lifecycle disclosure: the run is one pill.
  expect(tree.root.findAll((node: any) => node.props?.testID === 'notification-run-expand-merge-0')).toHaveLength(0);
  const [item] = tree.root.findByType(PillRow).props.items;
  expect(runCountLabel(item.run)).toBe('14 events');
  for (const [index, event] of events.entries()) {
    expect(item.run[index]).toMatchObject({ id: event.id, from: { kind: 'github' },
      event: { verb: 'Merged', number: String(4200 + index), title: `Change ${index}`, counted: true, mark: 'merged',
        spoken: `Merged PR #${4200 + index} Change ${index}` } });
    item.run[index].event.open.onPress();
    expect(openUrl).toHaveBeenLastCalledWith(event.systemEvent!.object!.url);
  }
  expect(tree.root.findAllByProps({ testID: 'pill-event-merge-13' })).toHaveLength(0);
  act(() => tree.update(<TranscriptPills run={rows[0]!.pillRun ?? [rows[0]!]} targetId="merge-13"
    resolve={() => ({ kind: 'system', name: 'Beeline' })} onOpenUrl={openUrl} />));
  expect(tree.root.findAllByProps({ testID: 'pill-event-merge-13' }).length).toBeGreaterThan(0);
  // Each event keeps its own send time.
  expect(item.run[0].time).not.toBe(item.run[13].time);
  act(() => tree.unmount());
});

it('counts a PR event once when webhook and subscription lines both stored it', () => {
  const line = (id: string): ChatDisplayMessage => ({ id, text: id, isUser: false, timestamp: 1_800_000_000, isSystemNotice: true,
    systemEvent: { subject: { kind: 'github', name: 'GitHub' }, verb: 'merged pull request',
      object: { text: 'Change', url: 'https://github.com/o/r/pull/7' } } });
  const say: ChatDisplayMessage = { id: 'm1', text: 'm1', isUser: false, timestamp: 1_800_000_000, pubkey: 'ruby',
    agentCommand: { kind: 'message', recipient: { id: 'claude', name: 'Claude', kind: 'agent' }, text: 'm1' } };
  const rows = foldPillRuns(foldPrLifecycleRuns([line('hook'), say, line('sub')]));
  const [item] = pillItems(rows[0]!.pillRun!, (id, name) => ({ kind: 'agent', seed: id, name }), {});
  expect(item!.run!.map(entry => entry.id)).toEqual(['hook', 'm1', 'sub']);
  expect(runCountLabel(item!.run!)).toBe('1 message · 1 event');
});

it('keeps corner-open inline outside lifecycle pills while checks-failing still pills and opens GitHub inside its thread', () => {
  const opened: ChatDisplayMessage = { id: 'open', text: '', isUser: false, timestamp: 1_800_000_000,
    daemonFact: { type: 'corner-open', cornerId: 'c1', objective: 'Fix the stop path', name: 'stop-path' } as never };
  const failed: ChatDisplayMessage = { id: 'fail', text: '', isUser: false, timestamp: 1_800_000_060,
    daemonFact: { type: 'checks-failing', cornerId: 'c2', objective: 'x', name: 'other', pullRequest: { url: 'https://github.com/o/r/pull/9' } } as never };
  const rows = foldPrLifecycleRuns([opened, failed]);
  expect(rows.map(row => row.id)).toEqual(['open', 'fail']);
  expect(rows[0]!.notificationLifecycleRun).toBeUndefined();
  const openCorner = vi.fn();
  const openUrl = vi.fn();
  const [item] = pillItems([rows[1]!], () => ({ kind: 'system', name: 'Beeline' }), { onOpenCorner: openCorner, onOpenUrl: openUrl, cornerId: 'c2' });
  expect(item).toMatchObject({ from: { kind: 'github' }, event: { source: 'github', verb: 'Failed', mark: 'failed', number: '9' } });
  item!.event!.open!.onPress();
  expect(openUrl).toHaveBeenCalledWith('https://github.com/o/r/pull/9');
});

it('draws a lone GitHub event and payments as separate closed pills', () => {
  const merge: ChatDisplayMessage = { id: 'e1', text: '', isUser: false, timestamp: 1_800_000_000, isSystemNotice: true,
    systemEvent: { subject: { kind: 'github', name: 'GitHub' }, verb: 'merged pull request',
      object: { text: 'Change', url: 'https://github.com/o/r/pull/7' } } };
  const [lone] = foldPrLifecycleRuns([merge]);
  const items = pillItems([lone!], () => ({ kind: 'system', name: 'Beeline' }), {});
  expect(items).toHaveLength(1);
  expect(items[0]).toMatchObject({ id: 'e1', system: false, from: { kind: 'github' }, event: { mark: 'merged' } });
  expect(items[0]!.run).toBeUndefined();
  const payment: ChatDisplayMessage = { id: 'p1', text: '', isUser: false, timestamp: 1_800_000_000,
    walletTx: { direction: 'out', amountText: '$1', counterparty: 'x', chain: 'base', balanceAfterUsd: '$9', txUrl: 'https://e.com' } as never };
  const [paid] = foldPrLifecycleRuns([payment]);
  let tree: any;
  act(() => { tree = create(<TranscriptPills run={[paid!]} resolve={() => ({ kind: 'system', name: 'Beeline' })} />); });
  expect(tree.root.findAllByType(PillRow)).toHaveLength(1);
  act(() => tree.unmount());
});

// Exercise the production chat renderer's row choice with native hosts replaced.
const routerPush = vi.hoisted(() => vi.fn());
vi.mock('expo-router', () => ({ router: { push: routerPush } }));
vi.mock('@/modal', () => ({ Modal: {} }));
vi.mock('@/buzz/app-sign-in', () => ({ openAppSignIn: vi.fn() }));
vi.mock('@/sync/transport/monolith-operation', () => ({ monolithPhoneOperation: vi.fn(), phoneOperationFailureReason: vi.fn() }));
vi.mock('@/components/buzz/VaultSaveCard', () => ({ VaultSaveCard: () => null }));
vi.mock('@/components/buzz/AgentSignInCard', () => ({
  AgentSignInCard: ({ testID, isOwner, onSubmit }: any) => React.createElement('Button', {
    testID, onPress: isOwner ? () => onSubmit('synthetic-code') : undefined,
  }),
}));
vi.mock('@/components/buzz/ComputerSession', () => ({ ComputerSessionCard: () => null }));
vi.mock('@/app/(app)/beeline/chat/RepositoryOnboardingCard', () => ({ RepositoryOnboardingCard: () => null }));
vi.mock('@/app/(app)/beeline/chat/chat-surface-values', () => ({
  knownAgentPubkeysFor: (agents: Map<string, unknown>) => new Set(agents.keys()),
  rosterAgent: () => undefined, durableFactLine: () => '',
}));
vi.mock('@/app/(app)/beeline/chat/MessageRow-ordinary', async () => {
  const { Text } = await import('react-native');
  return { OrdinaryRow: ({ message }: any) => <Text>{message.text}</Text> };
});
vi.mock('@/app/(app)/beeline/chat/MessageRow-swipe', () => ({ SwipeToReply: ({ children }: any) => <>{children}</> }));
vi.mock('@/app/(app)/beeline/chat/MessageRow', async importOriginal => ({
  ...await importOriginal<typeof import('@/app/(app)/beeline/chat/MessageRow')>(),
  useMessageRowRenderItem: ({ render }: any) => ({ item }: any) => render(item, {}),
}));
vi.mock('@/app/(app)/beeline/chat/message-card-models', async importOriginal => {
  const { Text } = await import('react-native');
  return {
    ...await importOriginal<typeof import('@/app/(app)/beeline/chat/message-card-models')>(),
    // A card shows its id and the actions it offers.
    GenericCard: ({ model }: any) => <Text testID={model.testID}>{(model.actions ?? []).map((action: any) => action.testID).join(' ')}</Text>,
  };
});
vi.mock('@/components/buzz/LifecycleCard', async () => {
  const { Text } = await import('react-native');
  return {
    GitHubEventCard: () => null,
    DaemonFactCard: ({ message, onOpenCorner, onOpenBacklog }: any) =>
      message.daemonFact?.type === 'backlog-added'
        ? React.createElement('Pressable', {
            testID: `backlog-added-open-${message.id}`,
            onPress: () => onOpenBacklog?.(message.daemonFact.roomId),
          }, React.createElement(Text, {}, `Added ${message.daemonFact.items?.[0]?.name ?? ''}`))
        : React.createElement('Pressable', {
            testID: `corner-open-${message.id}`,
            onPress: () => onOpenCorner?.(message.daemonFact?.cornerId),
          }, React.createElement(Text, {}, `Opened ${message.daemonFact?.name ?? ''}`)),
  };
});
vi.mock('@/components/buzz/GrantRequestCard', () => ({ GrantRequestCard: () => null }));
vi.mock('@/utils/open-external-url', () => ({ openExternalUrl: vi.fn() }));
vi.mock('@/ui/screens/transcript/cards/RequestMedia', () => ({ RequestMedia: () => null }));
vi.mock('@/components/buzz/AppMark', () => ({ AppMark: () => null }));
vi.mock('@/components/buzz/RoomReviewerActions', () => ({ RoomReviewerAutoMergeNotice: () => null, RoomReviewerSurfaceNotice: () => null }));
vi.mock('@/components/buzz/EmptyLedgerState', () => ({ EmptyLedgerState: () => null, cornerNeedsStarter: () => false }));
import { renderMessageRow, useMessageRowRenderItem } from '@/app/(app)/beeline/chat/MessageRow';
import {
  buildMessagePresentation,
  buildPendingMessageContext,
  messageFailureGroups,
  resolvePillIdentityFor,
} from '@/app/(app)/beeline/chat/message-row-presentation';

function useTestTranscriptRenderer(args: any) {
  const knownAgents = new Set<string>(args.agentByPubkey?.keys?.() ?? []);
  const resolvePillIdentity = (id: string, name: string, kind?: 'human' | 'agent') =>
    resolvePillIdentityFor(id, name, kind, args.agentByPubkey ?? new Map(), args.personProfileByPubkey ?? new Map());
  const failureGroups = messageFailureGroups(args.visibleMessages ?? [], args.outbox?.states);
  const room = {
    ...args,
    outbox: {
      states: args.outbox?.states ?? new Map(),
      failedIds: args.failedOutboxIds ?? new Set(),
      retry: args.outbox?.retry ?? (() => {}),
      dismiss: args.outbox?.dismiss ?? (() => {}),
    },
  };
  const win = {
    speakerRoleByPubkey: new Map(), agentProfileModelByPubkey: new Map(), personProfileByPubkey: new Map(),
    agentByPubkey: new Map(), roomParticipants: [], ...args, visibleMessageById: args.visibleMessageById ?? new Map(),
  };
  const renderItem = useMessageRowRenderItem({
    store: React.useMemo(createRoomTranscriptStore, []),
    render: (item: any, ctx: any) => renderMessageRow(item, ctx, { room, win, ex: { ...args, resolvePillIdentity } } as any),
    presentationForMessage: (item: any) =>
      buildMessagePresentation(item, { room, win } as any, failureGroups, args.cornerProposalAction ?? null),
    pendingContext: (item: any) => buildPendingMessageContext(item, args.visibleMessages ?? [], knownAgents),
    continuedIds: args.continuedAttributionIds ?? new Set(),
    precedingMessageById: args.immediatelyPrecedingVisibleMessageById ?? new Map(),
    messageById: args.visibleMessageById ?? new Map(),
    arrivalFlashMessageId: args.arrivalFlashMessageId ?? null,
    sourceLandingFlashMessageId: args.sourceLandingFlashMessageId ?? null,
  });
  return { renderItem };
}
import { foldTranscriptRows } from '@/buzz/room-message-store';
import { newestVisibleMessageId } from '@/buzz/read-cursor-advance';
import { monolithPhoneOperation } from '@/sync/transport/monolith-operation';

it.each([false, true])('UAR-1 chat renders person-facing report text immediately (desktop=%s)', desktop => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const args: Record<string, unknown> = {};
  args.personProfileByPubkey = new Map(); args.agentProfileModelByPubkey = new Map(); args.agentByPubkey = new Map([['ruby', {}], ['worker', {}]]);
  args.roomParticipants = []; args.rowActions = {}; args.desktopExperience = desktop; args.isDesktop = desktop;
  args.bylineOpeners = new Set(); args.hintMessageIds = new Set(); args.failedOutboxIds = new Set();
  args.outbox = { states: new Map(), retry: vi.fn() }; args.answerByMessageId = new Map(); args.visibleMessages = [];
  const message = (kind: 'human' | 'agent' | undefined): ChatDisplayMessage => ({
    id: 'report', text: 'Ruby reported to recipient', isUser: false, timestamp: 1_800_000_000,
    pubkey: 'ruby', isAgentAuthor: true, mentionPubkeys: ['worker'],
    agentCommand: { kind: 'report', recipient: { id: 'recipient', name: 'Recipient', handle: 'recipient', kind },
      text: 'needs-decision: Choose the endpoint' },
  });
  function Harness({ kind }: { kind: 'human' | 'agent' | undefined }) {
    const {
    renderItem: render,
  } = useTestTranscriptRenderer(args);
    return render({ item: message(kind) });
  }
  let tree: any;
  act(() => { tree = create(<Harness kind="human" />); });
  const renderedText = () => tree.root.findAllByType('Text').flatMap((node: any) => node.props.children).join(' ');
  expect(renderedText()).toContain('@recipient needs-decision: Choose the endpoint');
  act(() => tree.update(<Harness kind={undefined} />));
  expect(renderedText()).toContain('@recipient needs-decision: Choose the endpoint');
  act(() => tree.update(<Harness kind="agent" />));
  expect(renderedText()).not.toContain('Choose the endpoint');
  act(() => tree.unmount());
});

it('PR-CHAT-ONLY uses large PR cards and small failed-head lines with no PR title or number', async () => {
  const { RepositoryLifecycleRow } = await import('./PrLifecycleCard');
  const base = { id: 'copy', title: 'Setup: quiet defaults', kindLine: 'PR #112',
    url: 'https://github.com/owner/widgets/pull/112', actor: '', updatedBy: 'copy' };
  let tree: any;
  act(() => { tree = create(<RepositoryLifecycleRow item={{ ...base, kind: 'pull-request', state: 'PR opened' }} onOpenCorner={() => {}} onOpenUrl={() => {}} />); });
  expect(tree.root.findAllByType('Text').map((node: any) => node.props.v)).toContain('body');
  expect(tree.root.findAllByType('Text').map((node: any) => node.props.v)).toContain('heading');
  act(() => { tree.update(<RepositoryLifecycleRow item={{ ...base, kind: 'check', state: 'Failed check', title: '82828a8' }} onOpenCorner={() => {}} onOpenUrl={() => {}} />); });
  const text = tree.root.findAllByType('Text');
  expect(text.map((node: any) => node.props.v)).not.toContain('heading');
  expect(text.map((node: any) => node.props.v)).not.toContain('body');
  const words = (value: any): string => typeof value === 'string' ? value
    : Array.isArray(value) ? value.map(words).join('') : value?.props ? words(value.props.children) : '';
  expect(words(text[0].props.children)).toBe('Failed check 82828a8');
  act(() => tree.unmount());
});

it('keeps a lone thread opening and backlog-added unpilled as direct inline rows', () => {
  const opened: ChatDisplayMessage = { id: 'open', text: '', isUser: false, timestamp: 1_800_000_000,
    daemonFact: { type: 'corner-open', cornerId: 'c1', objective: 'Plan the launch', name: 'launch-plan' } as never };
  const added: ChatDisplayMessage = { id: 'added', text: '', isUser: false, timestamp: 1_800_000_010,
    daemonFact: { type: 'backlog-added', roomId: 'r1', items: [{ id: 't1', name: 'ship-tasks' }] } as never };
  const rows = foldPillRuns(foldPrLifecycleRuns([opened, added]));
  expect(rows.map(row => row.id)).toEqual(['open', 'added']);
  expect(rows[0]!.notificationLifecycleRun).toBeUndefined();
  expect(rows[0]!.pillRun).toBeUndefined();
  expect(rows[1]!.notificationLifecycleRun).toBeUndefined();
  expect(rows[1]!.pillRun).toBeUndefined();
});

const ROOM = '33333333-3333-4333-8333-333333333333';
const person = { kind: 'human', pubkey: 'a'.repeat(64), name: 'Ada' } as const;
const agent = { kind: 'agent', pubkey: 'b'.repeat(64), name: 'Agent' } as const;
const system = { kind: 'human', pubkey: SYSTEM_IDENTITY_PUBKEY, name: 'System' } as const;
const idFor = (number: number) => number.toString(16).padStart(64, '0');
const noticeId = idFor(7);
const bodyId = `system-line-${noticeId}`;
const mockHeading = 'Approval timed out for Morning card 24 Nov';

function display(number: number, patch: Partial<RoomViewMessage> = {}) {
  const value = readRoomViewMessage({
    id: idFor(number), text: 'Member speech', createdAt: 1_800_000_000 + number,
    author: person, presentation: 'message', ...patch,
  });
  expect(value).toBeTruthy();
  return displayRoomMessage(value!, person.pubkey);
}

function TranscriptFixture({ rows, desktop, openCorner = vi.fn() }: {
  rows: ChatDisplayMessage[]; desktop: boolean; openCorner?: (id: string) => void;
}) {
  const args = {
    viewerIsAgent: false, personProfileByPubkey: new Map(), agentProfileModelByPubkey: new Map(), agentByPubkey: new Map(), roomParticipants: [],
    decodedId: ROOM, cacheViewerPubkey: person.pubkey, rowActions: {}, openCorner: openCorner, desktopExperience: desktop, targetBranchNotice: vi.fn(),
    isDesktop: desktop, bylineOpeners: new Set(), hintMessageIds: new Set(), failedOutboxIds: new Set(),
    outbox: { states: new Map(), retry: vi.fn() }, answerByMessageId: new Map(), visibleMessages: rows,
  };
  const {
    renderItem: render,
  } = useTestTranscriptRenderer(args);
  return <>{(desktop ? rows : [...rows].reverse()).map(row => <React.Fragment key={row.id}>{render({ item: row })}</React.Fragment>)}</>;
}

const notice = { origin: 'system', visibility: 'notice' } as const;
const card = { origin: 'system', visibility: 'card' } as const;
const approvalUrl = 'https://approval.example/owner';
const voice = { id: ROOM, roomId: ROOM, startedAt: 1_800_000_000, participants: [] };
const systemCases: { name: string; patch: Partial<RoomViewMessage>; opened: string; copy?: string; visibleOnArrival?: boolean }[] = [
  { name: 'plain workflow expiry', patch: { presentation: 'system', systemTranscript: notice, text: mockHeading },
    opened: bodyId, copy: mockHeading },
  { name: 'closed workflow cancellation', patch: { presentation: 'system', systemTranscript: notice,
    text: 'Ada cancelled run 77c1e4aa', workflowRunEnd: 'abandoned',
    systemEvent: { verb: 'cancelled', subject: { kind: 'person', name: 'Ada' }, object: { text: 'run 77c1e4aa' } } },
    opened: bodyId, copy: 'Ada cancelled run 77c1e4aa' },
  { name: 'plain notice', patch: { presentation: 'system', text: 'Ada joined' }, opened: bodyId, copy: 'Ada joined' },
  { name: 'ended call', patch: { presentation: 'system', voiceCall: { ...voice, endedAt: 1_800_000_003 },
    text: 'Voice call ended' }, opened: bodyId, copy: 'Voice call ended' },
  { name: 'deleted member row', patch: { presentation: 'system', deleted: true, text: 'Ada deleted a message' },
    opened: bodyId, copy: 'Ada deleted a message' },
  { name: 'legacy System DM', patch: { text: 'Operator notice', author: system }, opened: bodyId, copy: 'Operator notice' },
  { name: 'approval', visibleOnArrival: true, patch: { presentation: 'card', systemTranscript: card, squireApproval: {
    agent, owner: person, title: 'Approve the request', detail: 'Example request', tool: 'operate_login',
    linkKind: 'approval', approvalUrl,
  } }, opened: 'squire-approval-card', copy: 'squire-approval-open' },
  { name: 'sign-in', visibleOnArrival: true, patch: { presentation: 'card', systemTranscript: card, agentSignIn: {
    agentId: agent.pubkey, ownerId: person.pubkey, harness: 'pi', status: 'pending',
    kind: 'api-key', provider: 'openrouter',
  } }, opened: `agent-sign-in-${noticeId}` },
  { name: 'wallet record', patch: { presentation: 'card', systemTranscript: card,
    walletTx: { direction: 'out', amountText: '$1', counterparty: 'Example', chain: 'base', balanceAfterUsd: '$9' } },
    opened: `notification-run-${noticeId}` },
  { name: 'wallet delegation record', patch: { presentation: 'card', systemTranscript: card,
    walletDelegation: { standing: true } }, opened: `notification-run-${noticeId}` },
  { name: 'provider lifecycle', patch: { presentation: 'system', systemTranscript: { origin: 'github', visibility: 'notice' },
    systemEvent: { kind: 'merged', subject: { kind: 'github', name: 'GitHub' }, verb: 'merged pull request',
      object: { text: 'Fix labels', url: 'https://github.com/example/example/pull/7' } } },
    opened: `pill-event-text-${noticeId}` },
];

it.each(systemCases.flatMap(entry => [false, true].map(desktop => ({ ...entry, desktop }))))(
  'renders $name at each transcript position (desktop=$desktop)',
  async ({ patch, opened, copy, desktop, name, visibleOnArrival }) => {
    for (const position of ['lone', 'first', 'middle', 'last']) {
      const target = display(7, patch);
      if (name === 'approval') target.agentCommand = { kind: 'message', recipient: { id: 'emberus', name: 'Emberus', kind: 'agent' }, text: 'Review the request' };
      const members = [display(1), display(2)];
      const input = position === 'lone' ? [target] : position === 'first' ? [target, ...members]
        : position === 'middle' ? [members[0]!, target, members[1]!] : [...members, target];
      const folded = foldTranscriptRows(input);
      expect(folded.hostIds.get(noticeId)).toBe(noticeId);
      let tree: any;
      act(() => { tree = create(<TranscriptFixture rows={folded.rows} desktop={desktop} />); });
      const body = () => tree.root.findAll((node: any) => typeof node.type === 'string' && node.props.testID === opened);
      const pills = tree.root.findAllByType(PillRow);
      if (visibleOnArrival) {
        expect(pills).toHaveLength(0);
      } else {
        expect(pills).toHaveLength(1);
        expect(pills[0].props.items.map((item: { id: string }) => item.id)).toEqual([noticeId]);
        expect(body()).toHaveLength(0);
        act(() => pills[0].findByType('Button').props.onPress());
      }
      expect(body()).toHaveLength(1);
      if (copy) expect(body()[0].props.children).toBe(copy);
      if (name === 'sign-in') {
        await act(async () => body()[0].props.onPress());
        expect(monolithPhoneOperation).toHaveBeenLastCalledWith('completeAgentSignIn', {
          roomId: ROOM, messageId: noticeId, code: 'synthetic-code',
        });
      }
      act(() => tree.unmount());
    }
  },
);

it.each([false, true])('resolves folded jumps across read boundaries and excludes hidden records (desktop=%s)', desktop => {
  const stop = display(3, {
    presentation: 'system', text: 'Ada stopped Agent', systemEvent: {
      kind: 'turn-cancelled', subject: { kind: 'person', id: person.pubkey, name: person.name },
      verb: 'stopped', object: { text: agent.name, id: agent.pubkey },
    },
  });
  const lifecycle = display(4, systemCases.at(-1)!.patch);
  const hidden = display(5, { presentation: 'system', text: 'A private receipt', systemTranscript: {
    origin: 'system', visibility: 'hidden',
  } });
  const active = display(6, { presentation: 'card', voiceCall: voice, text: 'Active call' });
  const failedHandoff = display(9, { presentation: 'card', systemTranscript: card, author: agent,
    text: 'Agent handed off escalate · run 6bcaac6e', workflowRunEnd: 'failed',
    systemEvent: { kind: 'workflow-handoff', subject: { kind: 'agent', name: 'Agent' }, verb: 'handed off' } });
  const abandonedHandoff = display(10, { presentation: 'card', systemTranscript: card, author: agent,
    text: 'Agent handed off abandoned · run 6bcaac6e', workflowRunEnd: 'abandoned',
    systemEvent: { kind: 'workflow-handoff', subject: { kind: 'agent', name: 'Agent' }, verb: 'handed off' } });
  const later = display(8, systemCases.at(-1)!.patch);
  const folded = foldTranscriptRows([stop, lifecycle, hidden, active, failedHandoff, abandonedHandoff, later]);
  expect(folded.rows.map(row => row.id)).toEqual([stop.id]);
  expect(folded.hostIds.get(lifecycle.id)).toBe(stop.id);
  expect(folded.hostIds.has(hidden.id)).toBe(false);
  expect(folded.hostIds.has(active.id)).toBe(false);
  expect(folded.hostIds.has(failedHandoff.id)).toBe(false);
  expect(folded.hostIds.has(abandonedHandoff.id)).toBe(false);
  let tree: any;
  act(() => { tree = create(<TranscriptFixture rows={folded.rows} desktop={desktop} />); });
  const pills = tree.root.findAllByType(PillRow);
  expect(pills).toHaveLength(1);
  const mixed = pills.find((pill: any) => pill.props.items[0].id === stop.id);
  expect(mixed.props.items[0].run.map((entry: { id: string }) => entry.id)).toEqual([stop.id, lifecycle.id, later.id]);
  act(() => mixed.findByType('Button').props.onPress());
  const ids = tree.root.findAllByType('Text').map((node: any) => node.props.testID);
  expect(ids).toContain(`system-line-${stop.id}`);
  expect(ids).toContain(`pill-event-text-${lifecycle.id}`);
  expect(ids).not.toContain(`system-line-${hidden.id}`);
  expect(ids).not.toContain(`system-line-${failedHandoff.id}`);
  expect(ids).not.toContain(`system-line-${abandonedHandoff.id}`);
  expect(ids).toContain(`pill-event-text-${later.id}`);
  act(() => tree.unmount());
});

it('keeps a thread opening inline and unpilled at its source message and opens the thread in one tap', () => {
  const source = display(1);
  const cornerId = '55555555-5555-4555-8555-555555555555';
  const marker = display(3, { presentation: 'card', systemTranscript: card,
    daemonFact: { type: 'corner-open', cornerId, name: 'sample-thread', objective: '', sourceMessageId: source.id },
  });
  const folded = foldTranscriptRows([source, display(2), marker]);
  expect(folded.hostIds.get(marker.id)).toBe(marker.id);
  expect(folded.rows.map(row => row.id)).toEqual([source.id, marker.id, idFor(2)]);
  expect(newestVisibleMessageId(folded.rows, [folded.rows[2]!])).toBe(marker.id);
  const openCorner = vi.fn();
  let tree: any;
  act(() => { tree = create(<TranscriptFixture rows={folded.rows} desktop openCorner={openCorner} />); });
  expect(tree.root.findAllByType(PillRow)).toHaveLength(0);
  const action = tree.root.find((node: any) => typeof node.type === 'string' && node.props.testID === `corner-open-${marker.id}`);
  act(() => action.props.onPress());
  expect(openCorner).toHaveBeenCalledWith(cornerId);
  act(() => tree.unmount());
});

it('keeps an anchored thread opening inline and separate from a following PR opening pill, and opens Tasks for backlog-added', () => {
  routerPush.mockClear();
  const source = display(1, { text: '@carbon yes go' });
  const marker = display(2, { presentation: 'card', systemTranscript: card,
    daemonFact: { type: 'corner-open', cornerId: ROOM, name: 'sample-thread', objective: '', sourceMessageId: source.id },
  });
  const backlog = display(3, { presentation: 'card', systemTranscript: card,
    daemonFact: { type: 'backlog-added', roomId: ROOM, items: [{ id: '11111111-1111-4111-8111-111111111111', name: 'ship-drag' }], sourceMessageId: source.id },
  });
  const opened = display(4, {
    presentation: 'system', systemTranscript: { origin: 'github', visibility: 'notice' },
    systemEvent: { subject: { kind: 'github', name: 'GitHub' }, verb: 'opened pull request',
      object: { text: 'Fix labels', url: 'https://github.com/example/example/pull/7' } },
  });
  const folded = foldTranscriptRows([source, marker, backlog, opened]);
  expect(folded.rows.map(row => row.id)).toEqual([source.id, marker.id, backlog.id, opened.id]);
  let tree: any;
  act(() => { tree = create(<TranscriptFixture rows={folded.rows} desktop={false} />); });
  const pills = tree.root.findAllByType(PillRow);
  expect(pills).toHaveLength(1);
  expect(pills[0].props.items).toHaveLength(1);
  expect(pills[0].props.items[0]).toMatchObject({ id: opened.id, event: { source: 'github', mark: 'opened' } });
  const backlogAction = tree.root.find((node: any) => typeof node.type === 'string' && node.props.testID === `backlog-added-open-${backlog.id}`);
  act(() => backlogAction.props.onPress());
  expect(routerPush).toHaveBeenCalledWith({
    pathname: '/beeline/tray',
    params: { chatId: ROOM },
  });
  act(() => tree.unmount());
});

it.each([false, true])('stacks consecutive membership system notices into one pill and opens both in order (desktop=%s)', desktop => {
  const removed = display(10, {
    presentation: 'system',
    systemTranscript: notice,
    text: '@lunchboxfortwo removed @emberus',
  });
  const joined = display(11, {
    presentation: 'system',
    systemTranscript: notice,
    text: '@crayon joined · invited by @lunchboxfortwo',
  });
  const folded = foldTranscriptRows([removed, joined]);
  expect(folded.rows).toHaveLength(1);
  expect(folded.rows[0]!.foldedIds).toEqual([removed.id, joined.id]);
  expect(folded.hostIds.get(removed.id)).toBe(removed.id);
  expect(folded.hostIds.get(joined.id)).toBe(removed.id);
  let tree: any;
  act(() => { tree = create(<TranscriptFixture rows={folded.rows} desktop={desktop} />); });
  const pills = tree.root.findAllByType(PillRow);
  expect(pills).toHaveLength(1);
  const [item] = pills[0].props.items;
  expect(item).toMatchObject({ id: removed.id, system: true, from: { kind: 'system', name: 'Beeline' } });
  expect(item.run.map((entry: { id: string }) => entry.id)).toEqual([removed.id, joined.id]);
  expect(runCountLabel(item.run)).toBe('2 messages');
  expect(tree.root.findAll((node: any) => typeof node.type === 'string' && node.props.testID === `system-line-${removed.id}`)).toHaveLength(0);
  act(() => pills[0].findByProps({ testID: 'run-pill' }).props.onPress());
  const lines = tree.root.findAll((node: any) => typeof node.type === 'string' && String(node.props.testID).startsWith('system-line-'));
  expect(lines.map((node: any) => [node.props.testID, node.props.children])).toEqual([
    [`system-line-${removed.id}`, '@lunchboxfortwo removed @emberus'],
    [`system-line-${joined.id}`, '@crayon joined · invited by @lunchboxfortwo'],
  ]);
  act(() => pills[0].findByProps({ testID: 'run-pill' }).props.onPress());
  expect(tree.root.findAll((node: any) => typeof node.type === 'string' && String(node.props.testID).startsWith('system-line-'))).toHaveLength(0);
  act(() => tree.unmount());
});
