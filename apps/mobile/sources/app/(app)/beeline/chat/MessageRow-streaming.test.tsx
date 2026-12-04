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
vi.mock('@/components/buzz/IdentityMark', () => ({ IdentityMark: () => null }));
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

import type { ChatDisplayMessage } from '@/buzz/room-view-presentation';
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
