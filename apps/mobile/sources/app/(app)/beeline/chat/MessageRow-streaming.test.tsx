import * as React from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create } from 'react-test-renderer';
import { beforeEach, expect, it, vi } from 'vitest';

vi.mock('react-native', async () => {
  const ReactModule = await import('react');
  const host = (name: string) => (props: any) => ReactModule.createElement(name, props, props.children);
  return {
    PixelRatio: { get: () => 1 },
    Platform: { OS: 'android', select: (choices: Record<string, unknown>) => choices.default },
    Pressable: host('Pressable'), ScrollView: host('ScrollView'), Text: host('Text'), View: host('View'),
    StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1, flatten: (style: unknown) => style },
    I18nManager: { isRTL: false },
    AppState: { currentState: 'active', addEventListener: () => ({ remove() {} }) },
    useWindowDimensions: () => ({ width: 390, height: 844 }),
  };
});
vi.mock('tamagui', async () => (await import('@/ui/screens/transcript/grammar-hosts.test-support')).tamaguiHosts());
vi.mock('lucide-react-native', async () => (await import('@/ui/screens/transcript/grammar-hosts.test-support')).lucideHosts());
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }) }));
vi.mock('@/components/buzz/CodeHighlighter', () => ({ CodeHighlighter: 'CodeHighlighter' }));
vi.mock('@/components/buzz/TranscriptSwipeable', () => ({ default: ({ children }: any) => children }));
vi.mock('@/components/buzz/IdentityMark', async () => {
  const ReactModule = await import('react');
  return { IdentityMark: (props: any) => ReactModule.createElement('IdentityMark', props) };
});
vi.mock('@/components/buzz/ArtifactCard', () => ({ ArtifactCard: () => null, openArtifactViewer: vi.fn() }));
vi.mock('@/components/buzz/ComputerSession', () => ({ openComputerSessionViewer: vi.fn() }));
vi.mock('@/buzz/artifact-viewport', () => ({ useArtifactRowVisible: () => true }));
vi.mock('expo-clipboard', () => ({ setStringAsync: vi.fn() }));
vi.mock('react-native-worklets', () => ({ runOnUISync: (fn: Function, ...args: unknown[]) => fn(...args) }));
vi.mock('@/components/buzz/RuntimeErrorBoundary', () => ({ RuntimeErrorBoundary: ({ children }: any) => children }));
vi.mock('@/buzz/chat-attachment', () => ({ formatAttachmentSize: () => '' }));
vi.mock('expo-router', () => ({ router: { navigate: vi.fn(), push: vi.fn() } }));
vi.mock('@/utils/open-external-url', () => ({ openExternalUrl: vi.fn() }));
vi.mock('@/modal', () => ({ Modal: { alert: vi.fn() } }));
vi.mock('@/sync/transport/monolith-operation', () => ({ monolithPhoneOperation: vi.fn(), phoneOperationFailureReason: vi.fn() }));

import { continuedSpeakerIds, ledgerSpeakerKey } from '@/buzz/ledger-attribution';
import { liveDraftMessages, projectActiveTurnStream } from '@/buzz/live-turn-stream';
import { foldTranscriptRows } from '@/buzz/room-message-store';
import type { ChatDisplayMessage } from '@/buzz/room-view-presentation';
import { rendersTranscriptRow } from '@/buzz/transcript-presentation';
import { CodeBlock } from '@/components/buzz/CodeBlock';
import { OrdinaryRow } from './MessageRow-ordinary';

beforeEach(() => { (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true; });

const AGENT = { pubkey: 'b'.repeat(64), kind: 'agent' as const, name: 'Ruby', handle: 'ruby' };
const noop = () => undefined;
const env = {
  room: { cacheViewerPubkey: 'a'.repeat(64), isReadOnlyDirectMessage: false, channelReferenceIndex: { rooms: [], corners: [] },
    decodedId: 'room', outbox: { retry: noop }, handleOpenProfile: noop, handleCopyLedgerMessage: noop,
    isDirectMessage: false, isArchived: false, viewerIsAgent: false, isCorner: false },
  win: { participantsHydrated: true, personProfileByPubkey: new Map(), agentByPubkey: new Map(), roomParticipants: [],
    handleOpenCode: noop, handleOpenMessageSource: noop, dismissComposerKeyboard: noop },
  ex: { replyTargetForMessage: noop, beginReply: noop, openMessageActions: noop, handleReactToMessage: noop,
    handleReportMessage: noop, handleCornerProposalDecision: noop,
    rowActions: { beginForward: noop, handleOpenChannelReference: noop, handleOpenMention: noop, handleForwardToNewCorner: noop } },
} as never;

const text = (node: any): string => typeof node === 'string' ? node
  : Array.isArray(node) ? node.map(text).join('') : node?.children ? text(node.children) : '';

it('streams a live draft through the activity row, then settles it as Markdown with a code frame', () => {
  const live: ChatDisplayMessage = {
    id: 'turn', text: '', timestamp: 1, isUser: false, pubkey: AGENT.pubkey, authorIdentity: AGENT,
    isAgentActivity: true, isAgentLiveTurn: true, activity: [], agentMessageDraft: 'Here is the fix:\n```ts\nconst a',
  };
  let tree: any;
  act(() => { tree = create(<OrdinaryRow message={live} ctx={{ continued: false }} env={env} />); });
  // The partial fence streams as the words written so far; no code frame opens yet.
  expect(text(tree.toJSON())).toContain('Here is the fix:\n```ts\nconst a');
  expect(tree.root.findAllByType(CodeBlock)).toHaveLength(0);

  act(() => tree.update(<OrdinaryRow message={{ ...live, agentMessageDraft: 'Here is the fix:\n```ts\nconst a = 1;\n```' }}
    ctx={{ continued: false }} env={env} />));
  expect(text(tree.toJSON())).toContain('const a = 1;');

  const settled: ChatDisplayMessage = { id: 'reply', text: 'Here is the fix:\n```ts\nconst a = 1;\n```', timestamp: 2,
    isUser: false, pubkey: AGENT.pubkey, authorIdentity: AGENT, isAgentAuthor: true };
  // The list draws the settled reply in a prose cell, never a recycled activity cell.
  act(() => tree.update(<OrdinaryRow key="reply" message={settled} ctx={{ continued: false }} env={env} />));
  expect(tree.root.findByType(CodeBlock).props).toMatchObject({ code: 'const a = 1;', language: 'ts', blockIndex: 0 });
  expect(text(tree.toJSON())).toContain('Here is the fix:');
  expect(text(tree.toJSON())).not.toContain('```');
  act(() => tree.unmount());
});

it('keeps avatar and name on a same-agent live turn projected after a hidden terminal handoff without showing the handoff', () => {
  const agent = { pubkey: AGENT.pubkey, displayName: 'Ruby', handle: 'ruby', face: 'owl' };
  const open: ChatDisplayMessage = {
    id: 'open', text: 'Starting run', timestamp: 1000, orderAtMs: 1_000_000, isUser: false,
    pubkey: AGENT.pubkey, authorIdentity: { ...AGENT, face: 'owl' }, isAgentAuthor: true,
  };
  const failedHandoff: ChatDisplayMessage = {
    id: 'wf-failed', text: 'Ruby handed off escalate', timestamp: 1030, orderAtMs: 1_030_000, isUser: false,
    isSystemNotice: true, presentation: 'card', workflowRunEnd: 'failed',
    systemEvent: { kind: 'workflow-handoff', verb: 'handed off', subject: { kind: 'agent', name: 'Ruby' } },
  };
  const turn = {
    agentPubkey: AGENT.pubkey, requestId: 'req-live', status: 'working' as const, startedAt: 1060, createdAt: 1060,
  };
  const drafts = liveDraftMessages([{
    kind: 'draft', key: 'draft:ruby:req-live', stableId: 'draft:ruby:req-live',
    agentPubkey: AGENT.pubkey, requestId: 'req-live', closed: false, createdAt: 1060,
    activeTool: { kind: 'read', id: 'tool-1', progress: 1 },
  }], [], [turn]);
  const folded = foldTranscriptRows([open, failedHandoff, ...drafts]);
  const projected = projectActiveTurnStream(
    folded.rows.filter(rendersTranscriptRow),
    [turn],
    false,
    folded.speakerBreakIds,
  );
  expect(projected.rows.map((row) => row.id)).toEqual(['open', `active-turn-stream:${AGENT.pubkey}:req-live`]);
  const liveRow = projected.rows[1]!;
  const continued = continuedSpeakerIds(projected.rows.map((m) => ({
    id: m.id,
    speaker: ledgerSpeakerKey(m, new Set([AGENT.pubkey])),
    isMachine: m.isAgentActivity,
    hasReplyReference: Boolean(m.replyToId),
    breaksSpeakerRun: projected.speakerBreakIds.has(m.id),
  })));
  expect(continued.has(liveRow.id)).toBe(false);

  const rowEnv = {
    ...(env as Record<string, unknown>),
    win: { ...(env as any).win, agentByPubkey: new Map([[AGENT.pubkey, agent]]) },
  } as never;
  let tree: any;
  act(() => {
    tree = create(
      <OrdinaryRow
        message={liveRow}
        ctx={{
          continued: continued.has(liveRow.id),
          firstBylineOfDay: false,
          immediatelyPrecedingMessage: open,
        }}
        env={rowEnv}
      />,
    );
  });
  expect(text(tree.toJSON())).toContain('Ruby');
  expect(text(tree.toJSON())).not.toContain('handed off');
  expect(tree.root.findByType('IdentityMark').props).toMatchObject({
    seed: AGENT.pubkey, kind: 'agent', face: 'owl',
  });
  act(() => tree.unmount());
});

it('keeps speaker grouping on a live turn started before a hidden terminal handoff when a tool update arrives after it', () => {
  const agent = { pubkey: AGENT.pubkey, displayName: 'Ruby', handle: 'ruby', face: 'owl' };
  const open: ChatDisplayMessage = {
    id: 'open', text: 'Starting run', timestamp: 1000, orderAtMs: 1_000_000, isUser: false,
    pubkey: AGENT.pubkey, authorIdentity: { ...AGENT, face: 'owl' }, isAgentAuthor: true,
  };
  const earlierTurn = {
    agentPubkey: AGENT.pubkey, requestId: 'req-before', status: 'working' as const, startedAt: 1010, createdAt: 1010,
  };
  const laterTurn = {
    agentPubkey: AGENT.pubkey, requestId: 'req-after', status: 'working' as const, startedAt: 1060, createdAt: 1060,
  };
  const drafts = liveDraftMessages([
    {
      kind: 'draft', key: 'draft:ruby:req-before', stableId: 'draft:ruby:req-before',
      agentPubkey: AGENT.pubkey, requestId: 'req-before', closed: false, createdAt: 1010,
      activeTool: { kind: 'read', id: 'tool-before', progress: 1 },
    },
    {
      kind: 'draft', key: 'draft:ruby:req-after', stableId: 'draft:ruby:req-after',
      agentPubkey: AGENT.pubkey, requestId: 'req-after', closed: false, createdAt: 1060,
      activeTool: { kind: 'read', id: 'tool-after-turn', progress: 1 },
    },
  ], [], [earlierTurn, laterTurn]);
  const failedHandoff: ChatDisplayMessage = {
    id: 'wf-failed', text: 'Ruby handed off escalate', timestamp: 1030, orderAtMs: 1_030_000, isUser: false,
    isSystemNotice: true, presentation: 'card', workflowRunEnd: 'failed',
    systemEvent: { kind: 'workflow-handoff', verb: 'handed off', subject: { kind: 'agent', name: 'Ruby' } },
  };
  const toolAfterHandoff: ChatDisplayMessage = {
    id: 'tool-after', text: '', timestamp: 1040, orderAtMs: 1_040_000, isUser: false,
    pubkey: AGENT.pubkey, authorIdentity: { ...AGENT, face: 'owl' },
    isAgentAuthor: true, isAgentActivity: true, isAgentLiveTurn: false, requestId: 'req-before',
    activity: [{ kind: 'tool', title: 'Read file', text: 'checked config' }],
  };
  const folded = foldTranscriptRows([open, drafts[0]!, failedHandoff, toolAfterHandoff, drafts[1]!]);
  const projected = projectActiveTurnStream(
    folded.rows.filter(rendersTranscriptRow),
    [earlierTurn, laterTurn],
    false,
    folded.speakerBreakIds,
  );
  expect(projected.rows.map((row) => row.id)).toEqual([
    'open',
    `active-turn-stream:${AGENT.pubkey}:req-before`,
    `active-turn-stream:${AGENT.pubkey}:req-after`,
  ]);
  const earlierLive = projected.rows[1]!;
  const laterLive = projected.rows[2]!;
  expect(earlierLive.activity).toEqual(toolAfterHandoff.activity);
  const continued = continuedSpeakerIds(projected.rows.map((m) => ({
    id: m.id,
    speaker: ledgerSpeakerKey(m, new Set([AGENT.pubkey])),
    isMachine: m.isAgentActivity,
    hasReplyReference: Boolean(m.replyToId),
    breaksSpeakerRun: projected.speakerBreakIds.has(m.id),
  })));
  expect(continued.has(earlierLive.id)).toBe(true);
  expect(continued.has(laterLive.id)).toBe(false);

  const rowEnv = {
    ...(env as Record<string, unknown>),
    win: { ...(env as any).win, agentByPubkey: new Map([[AGENT.pubkey, agent]]) },
  } as never;
  let earlierTree: any;
  let laterTree: any;
  act(() => {
    earlierTree = create(
      <OrdinaryRow
        message={earlierLive}
        ctx={{
          continued: continued.has(earlierLive.id),
          firstBylineOfDay: false,
          immediatelyPrecedingMessage: open,
        }}
        env={rowEnv}
      />,
    );
    laterTree = create(
      <OrdinaryRow
        message={laterLive}
        ctx={{
          continued: continued.has(laterLive.id),
          firstBylineOfDay: false,
          immediatelyPrecedingMessage: earlierLive,
        }}
        env={rowEnv}
      />,
    );
  });
  expect(text(earlierTree.toJSON())).not.toContain('Ruby');
  expect(earlierTree.root.findAllByType('IdentityMark')).toHaveLength(0);
  expect(text(laterTree.toJSON())).toContain('Ruby');
  expect(text(laterTree.toJSON())).not.toContain('handed off');
  expect(laterTree.root.findByType('IdentityMark').props).toMatchObject({
    seed: AGENT.pubkey, kind: 'agent', face: 'owl',
  });
  act(() => {
    earlierTree.unmount();
    laterTree.unmount();
  });
});
