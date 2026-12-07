import * as React from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create } from 'react-test-renderer';
import { afterEach, expect, it, vi } from 'vitest';
import type { RoomViewMessage } from '@beeline/api-contract/phone';
import { publishViewerConversation, removeViewerConversation, type ViewerMessage } from '@/buzz/viewer-conversation';

vi.mock('react-native', () => ({ Platform: { OS: 'android' }, useWindowDimensions: () => ({ width: 412, height: 860 }) }));
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 24, left: 0, right: 0 }) }));
vi.mock('react-native-keyboard-controller', () => ({ useKeyboardState: (pick: (state: { height: number }) => number) => pick({ height: 0 }) }));
vi.mock('@/components/buzz/ConversationComposer', () => ({
  COMPOSER_SINGLE_LINE_INPUT_HEIGHT: 26,
  ConversationComposer: (props: Record<string, unknown>) => React.createElement('ConversationComposer', props),
}));
vi.mock('@/ui/screens/viewers/TalkDock', () => ({
  TalkDock: (props: Record<string, unknown>) => React.createElement('TalkDock', props, props.composer as React.ReactNode),
}));

import { ViewerConversationDock } from './ViewerConversationDock';

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ROOM_ID = 'viewer-dock-test-room';
const RUBY = { pubkey: 'b'.repeat(64), kind: 'agent' as const, name: 'Ruby', handle: 'ruby' };

function agentMessage(id: string, text: string, reply?: { eventId: string; rootId?: string }): RoomViewMessage {
  return {
    id,
    text,
    createdAt: 1700000000,
    version: 0,
    presentation: 'message',
    author: RUBY,
    ...(reply ? { reply: { channelId: ROOM_ID, eventId: reply.eventId, rootId: reply.rootId ?? reply.eventId } } : {}),
  };
}

afterEach(() => {
  removeViewerConversation(ROOM_ID);
});

it.each([
  // The live browser stacks Talk to agent above its 44 px keyboard button: 12 + 44 + 12.
  ['computer', 24 + 12 + 44 + 12],
  ['artifact', 24 + 12],
] as const)('a closed %s dock sits at its resting height above the home indicator', (kind, bottom) => {
  let tree: any;
  act(() => { tree = create(<ViewerConversationDock kind={kind} title="Checkout" />); });
  expect(tree.root.findByType('TalkDock' as any).props.bottom).toBe(bottom);
  act(() => tree.unmount());
});

it('Reproduction artifact-convo-dock-issues: filters unrelated PR wakes, admits direct and chained replies, and omits duplicate Viewing pills', async () => {
  let messages: RoomViewMessage[] = [agentMessage('m-initial', 'Shared Grunt architecture map v1')];
  const sentPayloads: ViewerMessage[] = [];
  const publish = () => {
    publishViewerConversation({
      roomId: ROOM_ID,
      messages,
      send: async (input) => {
        sentPayloads.push(input);
        input.onPrepared?.('m-user-1');
        return true;
      },
    });
  };
  publish();

  let tree: any;
  act(() => {
    tree = create(
      <ViewerConversationDock kind="artifact" title="Grunt architecture map v1" roomId={ROOM_ID} agentHandle="ruby" />,
    );
  });

  const dock = () => tree.root.findByType('TalkDock' as any);
  const composer = () => tree.root.findByType('ConversationComposer' as any);

  expect(dock().props.heading).toBe('Ruby');
  expect(dock().props.scopeLabel).toBe('This artifact');
  expect(dock().props.contextLabel).toBeUndefined();
  expect(composer().props.placeholder).toBe('Ask Ruby about this…');

  act(() => dock().props.onToggle());
  act(() => composer().props.onChangeText('Does the trial lane promote models?'));
  await act(async () => { await composer().props.onSend(); });

  // Keeps the [Viewing artifact: ...] envelope on send for the agent and main chat.
  expect(sentPayloads).toHaveLength(1);
  expect(sentPayloads[0]?.context).toBe('Viewing artifact: Grunt architecture map v1');

  // Deliver a direct reply, an unrelated PR-merge wake from the same agent, and a chained follow-up reply.
  act(() => {
    messages = [
      ...messages,
      agentMessage('m-ruby-direct', '**Recommendation:** combine trial results.', { eventId: 'm-user-1', rootId: 'm-user-1' }),
      agentMessage('m-ruby-pr-wake', 'No action needed: the audit PR #392 merged.', { eventId: 'm-webhook-pr-392', rootId: 'm-webhook-pr-392' }),
      agentMessage('m-ruby-unlinked', 'Scheduled status heartbeat with no reply link.'),
      agentMessage('m-ruby-chained', 'I can open a thread for that.', { eventId: 'm-ruby-direct', rootId: 'm-user-1' }),
    ];
    publish();
  });

  expect(dock().props.entries).toEqual([
    { id: 'local:1', speaker: 'You', text: 'Does the trial lane promote models?', mine: true },
    { id: 'm-ruby-direct', speaker: 'Ruby', text: '**Recommendation:** combine trial results.', mine: false },
    { id: 'm-ruby-chained', speaker: 'Ruby', text: 'I can open a thread for that.', mine: false },
  ]);

  act(() => tree.unmount());
});

it('admits a fast agent reply arriving before send() resolves and rolls back a failed send', async () => {
  let messages: RoomViewMessage[] = [agentMessage('m-init', 'Hello')];
  let resolveSend!: (ok: boolean) => void;
  let sendCount = 0;
  const publish = () => {
    publishViewerConversation({
      roomId: ROOM_ID,
      messages,
      send: (input) => {
        sendCount += 1;
        const id = `m-sent-${sendCount}`;
        input.onPrepared?.(id);
        return new Promise<boolean>((resolve) => { resolveSend = resolve; });
      },
    });
  };
  publish();

  let tree: any;
  act(() => {
    tree = create(<ViewerConversationDock kind="artifact" title="Spec.md" roomId={ROOM_ID} agentHandle="ruby" />);
  });
  const dock = () => tree.root.findByType('TalkDock' as any);
  const composer = () => tree.root.findByType('ConversationComposer' as any);
  act(() => dock().props.onToggle());

  // 1. Fast reply arrives while send() is still pending.
  act(() => composer().props.onChangeText('Quick question'));
  let pendingSend!: Promise<boolean>;
  act(() => { pendingSend = composer().props.onSend(); });

  act(() => {
    messages = [...messages, agentMessage('m-fast-reply', 'Fast answer.', { eventId: 'm-sent-1', rootId: 'm-sent-1' })];
    publish();
  });

  expect(dock().props.entries).toEqual([
    { id: 'local:1', speaker: 'You', text: 'Quick question', mine: true },
    { id: 'm-fast-reply', speaker: 'Ruby', text: 'Fast answer.', mine: false },
  ]);

  await act(async () => { resolveSend(true); await pendingSend; });

  // 2. A refused send rolls back its optimistic entry and tracked ID.
  act(() => composer().props.onChangeText('Will fail'));
  act(() => { pendingSend = composer().props.onSend(); });
  await act(async () => { resolveSend(false); await pendingSend; });

  act(() => {
    messages = [...messages, agentMessage('m-late-for-failed', 'Should not match failed send.', { eventId: 'm-sent-2', rootId: 'm-sent-2' })];
    publish();
  });

  expect(dock().props.entries.map((entry: { id: string }) => entry.id)).toEqual(['local:1', 'm-fast-reply']);
  act(() => tree.unmount());
});

it('shows an inline context-switch divider only when the artifact changes mid-session', async () => {
  let seq = 0;
  publishViewerConversation({
    roomId: ROOM_ID,
    messages: [],
    send: async (input) => {
      seq += 1;
      input.onPrepared?.(`m-switch-${seq}`);
      return true;
    },
  });

  let tree: any;
  act(() => {
    tree = create(<ViewerConversationDock kind="artifact" title="file-a.md" roomId={ROOM_ID} />);
  });
  const dock = () => tree.root.findByType('TalkDock' as any);
  const composer = () => tree.root.findByType('ConversationComposer' as any);
  expect(composer().props.placeholder).toBe('Ask about this…');

  act(() => dock().props.onToggle());

  // Two sends on file-a.md: zero context-change dividers.
  act(() => composer().props.onChangeText('First on A'));
  await act(async () => { await composer().props.onSend(); });
  act(() => composer().props.onChangeText('Second on A'));
  await act(async () => { await composer().props.onSend(); });

  expect(dock().props.entries).toEqual([
    { id: 'local:1', speaker: 'You', text: 'First on A', mine: true },
    { id: 'local:2', speaker: 'You', text: 'Second on A', mine: true },
  ]);

  // Switch to adapter-audit.md and send: emits one divider on the switch turn.
  act(() => {
    tree.update(<ViewerConversationDock kind="artifact" title="adapter-audit.md" roomId={ROOM_ID} />);
  });
  act(() => composer().props.onChangeText('Question on B'));
  await act(async () => { await composer().props.onSend(); });

  expect(dock().props.entries).toEqual([
    { id: 'local:1', speaker: 'You', text: 'First on A', mine: true },
    { id: 'local:2', speaker: 'You', text: 'Second on A', mine: true },
    { id: 'local:3', speaker: 'You', text: 'Question on B', mine: true, contextChange: 'Switched to adapter-audit.md' },
  ]);

  // Two replies push the switch turn to index 0 of the 3-entry window; its divider must stay attached.
  act(() => {
    publishViewerConversation({
      roomId: ROOM_ID,
      messages: [
        agentMessage('m-reply-b-1', 'First reply on B', { eventId: 'm-switch-3', rootId: 'm-switch-3' }),
        agentMessage('m-reply-b-2', 'Second reply on B', { eventId: 'm-reply-b-1', rootId: 'm-switch-3' }),
      ],
      send: async (input) => {
        seq += 1;
        input.onPrepared?.(`m-switch-${seq}`);
        return true;
      },
    });
  });

  expect(dock().props.entries).toEqual([
    { id: 'local:3', speaker: 'You', text: 'Question on B', mine: true, contextChange: 'Switched to adapter-audit.md' },
    { id: 'm-reply-b-1', speaker: 'Ruby', text: 'First reply on B', mine: false },
    { id: 'm-reply-b-2', speaker: 'Ruby', text: 'Second reply on B', mine: false },
  ]);

  // Another send on adapter-audit.md: no second divider.
  act(() => composer().props.onChangeText('Follow-up on B'));
  await act(async () => { await composer().props.onSend(); });

  expect(dock().props.entries).toEqual([
    { id: 'm-reply-b-1', speaker: 'Ruby', text: 'First reply on B', mine: false },
    { id: 'm-reply-b-2', speaker: 'Ruby', text: 'Second reply on B', mine: false },
    { id: 'local:4', speaker: 'You', text: 'Follow-up on B', mine: true },
  ]);

  act(() => tree.unmount());
});

it('detects switching between distinct attachments that share the same filename while keeping the send envelope', async () => {
  const sentContexts: string[] = [];
  let seq = 0;
  publishViewerConversation({
    roomId: ROOM_ID,
    messages: [],
    send: async (input) => {
      sentContexts.push(input.context);
      seq += 1;
      input.onPrepared?.(`m-same-name-${seq}`);
      return true;
    },
  });

  const fileA = { url: '/v1/media/file-a', name: 'report.md', mimeType: 'text/markdown', size: 120 };
  const fileB = { url: '/v1/media/file-b', name: 'report.md', mimeType: 'text/markdown', size: 240 };

  let tree: any;
  act(() => {
    tree = create(<ViewerConversationDock kind="artifact" title="report.md" artifact={fileA} roomId={ROOM_ID} />);
  });
  const dock = () => tree.root.findByType('TalkDock' as any);
  const composer = () => tree.root.findByType('ConversationComposer' as any);
  act(() => dock().props.onToggle());

  act(() => composer().props.onChangeText('About first report'));
  await act(async () => { await composer().props.onSend(); });

  act(() => {
    tree.update(<ViewerConversationDock kind="artifact" title="report.md" artifact={fileB} roomId={ROOM_ID} />);
  });
  act(() => composer().props.onChangeText('About second report'));
  await act(async () => { await composer().props.onSend(); });

  expect(sentContexts).toEqual(['Viewing artifact: report.md', 'Viewing artifact: report.md']);
  expect(dock().props.entries).toEqual([
    { id: 'local:1', speaker: 'You', text: 'About first report', mine: true },
    { id: 'local:2', speaker: 'You', text: 'About second report', mine: true, contextChange: 'Switched to report.md' },
  ]);

  act(() => tree.unmount());
});

it('preserves the compact browser context line on sent turns', async () => {
  publishViewerConversation({
    roomId: ROOM_ID,
    messages: [],
    send: async (input) => {
      input.onPrepared?.('m-browser-1');
      return true;
    },
  });

  let tree: any;
  act(() => {
    tree = create(
      <ViewerConversationDock
        kind="computer"
        title="Checkout · Chrome"
        roomId={ROOM_ID}
        agentHandle="ruby"
        captureScreen={async () => 'base64-frame'}
      />,
    );
  });
  const dock = () => tree.root.findByType('TalkDock' as any);
  const composer = () => tree.root.findByType('ConversationComposer' as any);
  expect(dock().props.compact).toBe(true);
  expect(dock().props.scopeLabel).toBeUndefined();

  act(() => dock().props.onToggle());
  act(() => composer().props.onChangeText('Click continue'));
  await act(async () => { await composer().props.onSend(); });

  expect(dock().props.entries).toEqual([
    { id: 'local:1', speaker: 'You', text: 'Click continue', mine: true, context: 'Viewing shared browser' },
  ]);

  act(() => tree.unmount());
});

it('shows both messages while browser capture is still outstanding', async () => {
  let supplyScreenshot!: (screenshot: string) => void;
  const capture = new Promise<string>(resolve => { supplyScreenshot = resolve; });
  const captureScreen = vi.fn(() => capture);
  const send = vi.fn(async (input: ViewerMessage) => Boolean(await input.captureScreen?.()));
  publishViewerConversation({ roomId: ROOM_ID, messages: [], send });
  let tree: any;
  act(() => {
    tree = create(<ViewerConversationDock kind="computer" title="Checkout" roomId={ROOM_ID}
      captureScreen={captureScreen} />);
  });
  const dock = () => tree.root.findByType('TalkDock' as any);
  const composer = () => tree.root.findByType('ConversationComposer' as any);
  act(() => dock().props.onToggle());
  const receipts: Promise<boolean>[] = [];
  try {
    for (const text of ['First message', 'Second message']) {
      act(() => composer().props.onChangeText(text));
      act(() => { receipts.push(composer().props.onSend()); });
    }
    expect(dock().props.entries.map((entry: { text: string }) => entry.text)).toEqual([
      'First message', 'Second message',
    ]);
    expect(composer().props.disabled).toBe(false);
    expect(send).toHaveBeenCalledTimes(2);
  } finally {
    await act(async () => {
      supplyScreenshot('frame');
      await Promise.all(receipts);
    });
    act(() => tree.unmount());
  }
});
