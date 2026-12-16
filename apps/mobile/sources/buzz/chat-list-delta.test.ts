import { describe, expect, it } from 'vitest';
import { offscreenMessageFits, projectSidebarPreview, type ChatListView, type RoomViewMessage } from '@beeline/api-contract/phone';
import { applyChatListDelta } from './chat-list-delta';

const VIEWER = 'a'.repeat(64);
const AGENT = 'b'.repeat(64);
const SYSTEM = '0'.repeat(64);
const ROOM = '11111111-1111-4111-8111-111111111111';
const WORKSPACE = '22222222-2222-4222-8222-222222222222';

const baseMessage = (id: string, createdAt: number, overrides: Partial<RoomViewMessage> = {}): RoomViewMessage => ({
  id: id.padEnd(64, '0'),
  text: 'hello',
  createdAt,
  presentation: 'message',
  author: { pubkey: AGENT, kind: 'agent', name: 'Bee' },
  ...overrides,
});

const listView = (unread = false): ChatListView => ({
  workspace: { id: WORKSPACE, name: 'Hive', visibility: 'public', role: 'owner', updatedAt: 1 },
  viewer: { pubkey: VIEWER, kind: 'human', name: 'Owner' },
  chats: [{
    room: { id: ROOM, workspaceId: WORKSPACE, name: 'experiments', visibility: 'public', archived: false, createdAt: 1, updatedAt: 1 },
    leaveDeletesRoom: false,
    memberCount: 2,
    latestAgentTurns: [],
    latestMessage: baseMessage('1', 10),
    unread,
  }],
  truncated: false,
  watchFilters: [],
});

describe('applyChatListDelta unread filtering', () => {
  it('does not light unread for incoming agentCommand message-deltas', () => {
    const view = listView(false);
    const next = applyChatListDelta(view, {
      type: 'message-delta',
      roomId: ROOM,
      message: baseMessage('2', 20, {
        presentation: 'card',
        agentCommand: { kind: 'order', recipient: { id: AGENT, name: 'Bee', kind: 'agent' }, text: 'Run check' },
      }),
    });
    expect(next.chats[0]?.unread).toBe(false);
  });

  it('does not light unread for hidden systemTranscript or hidden status systemEvent rows', () => {
    const hiddenCases: Array<{ label: string; patch: Partial<RoomViewMessage> }> = [
      {
        label: 'systemTranscript hidden',
        patch: { presentation: 'system', systemTranscript: { origin: 'system', visibility: 'hidden' } },
      },
      {
        label: 'squire-approval-decided',
        patch: {
          presentation: 'card',
          author: { pubkey: SYSTEM, kind: 'agent', name: 'Beeline' },
          systemEvent: { kind: 'squire-approval-decided', subject: { kind: 'system', name: 'Squire' }, verb: 'was allowed' },
        },
      },
      {
        label: 'grant-decided',
        patch: {
          presentation: 'system',
          author: { pubkey: SYSTEM, kind: 'agent', name: 'Beeline' },
          systemEvent: { kind: 'grant-decided', subject: { kind: 'system', name: 'Grant' }, verb: 'was allowed' },
        },
      },
      {
        label: 'connector-offer-decided',
        patch: {
          presentation: 'system',
          author: { pubkey: SYSTEM, kind: 'agent', name: 'Beeline' },
          systemEvent: { kind: 'connector-offer-decided', subject: { kind: 'system', name: 'Connector' }, verb: 'was connected' },
        },
      },
      {
        label: 'computer-session-activity',
        patch: {
          presentation: 'system',
          author: { pubkey: SYSTEM, kind: 'agent', name: 'Beeline' },
          systemEvent: { kind: 'computer-session-activity', subject: { kind: 'system', name: 'Computer' }, verb: 'ran' },
        },
      },
      {
        label: 'non-failed workflow-handoff',
        patch: {
          presentation: 'card',
          systemEvent: { kind: 'workflow-handoff', subject: { kind: 'agent', name: 'Bee' }, verb: 'handed off' },
        },
      },
      {
        label: 'done workflow-handoff',
        patch: {
          presentation: 'card',
          workflowRunEnd: 'done',
          systemEvent: { kind: 'workflow-handoff', subject: { kind: 'agent', name: 'Bee' }, verb: 'handed off' },
        },
      },
    ];

    for (const [index, entry] of hiddenCases.entries()) {
      const view = listView(false);
      const next = applyChatListDelta(view, {
        type: 'message-delta',
        roomId: ROOM,
        message: baseMessage(`a${index}`, 20 + index, entry.patch),
      });
      expect(next.chats[0]?.unread, entry.label).toBe(false);
    }
  });

  it('lights unread for normal incoming messages and failed/abandoned workflow handoffs when not viewing', () => {
    const normal = applyChatListDelta(listView(false), {
      type: 'message-delta',
      roomId: ROOM,
      message: baseMessage('3', 30),
    });
    expect(normal.chats[0]?.unread).toBe(true);

    for (const status of ['failed', 'abandoned'] as const) {
      const next = applyChatListDelta(listView(false), {
        type: 'message-delta',
        roomId: ROOM,
        message: baseMessage(`4${status[0]}`, 40, {
          presentation: 'card',
          workflowRunEnd: status,
          systemEvent: { kind: 'workflow-handoff', subject: { kind: 'agent', name: 'Bee' }, verb: 'handed off' },
        }),
      });
      expect(next.chats[0]?.unread, status).toBe(true);
    }
  });

  it('does not light unread for oversized off-screen agentCommand or hidden status sidebar-previews', () => {
    const oversizedText = 'X'.repeat(3000);
    const agentCommandDelta = {
      type: 'message-delta' as const,
      roomId: ROOM,
      message: baseMessage('5', 50, {
        text: oversizedText,
        presentation: 'card',
        agentCommand: { kind: 'order', recipient: { id: AGENT, name: 'Bee', kind: 'agent' }, text: oversizedText },
      }),
    };
    expect(offscreenMessageFits(agentCommandDelta)).toBe(false);
    const agentPreview = projectSidebarPreview(agentCommandDelta, VIEWER);
    expect(applyChatListDelta(listView(false), agentPreview).chats[0]?.unread).toBe(false);

    const hiddenStatusDelta = {
      type: 'message-delta' as const,
      roomId: ROOM,
      message: baseMessage('6', 60, {
        text: oversizedText,
        presentation: 'card',
        author: { pubkey: SYSTEM, kind: 'agent', name: 'Beeline' },
        systemEvent: { kind: 'squire-approval-decided', subject: { kind: 'system', name: 'Squire' }, verb: 'was allowed' },
      }),
    };
    expect(offscreenMessageFits(hiddenStatusDelta)).toBe(false);
    const hiddenPreview = projectSidebarPreview(hiddenStatusDelta, VIEWER);
    const base = listView(false);
    const afterHidden = applyChatListDelta(base, hiddenPreview);
    expect(afterHidden).toBe(base);
    expect(afterHidden.chats[0]?.unread).toBe(false);
  });
});
