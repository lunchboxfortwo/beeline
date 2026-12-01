import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PhoneContext } from './context.js';
import type { MessageRow, RoomReadRow } from './types.js';

const mocks = vi.hoisted(() => ({
  phoneRoomRows: vi.fn(),
  phoneCornerRoomEnrichment: vi.fn(),
  readWorkThread: vi.fn(),
  readMemberDeliveries: vi.fn(),
  phoneDecorateCornerOpenCards: vi.fn(async (_ctx, _roomId, messages) => messages),
  phoneDecorateMessageCards: vi.fn(async (_ctx, _roomId, messages) => messages),
  phoneRoomChatLinks: vi.fn(async () => ({
    messages: [{ id: 'msg-1', roomId: 'room-1', preview: 'hello' }],
    threads: [],
  })),
  phoneAttachmentFacts: vi.fn(async () => ({ expired: new Set<string>(), artifacts: new Map() })),
  projectCalls: 0,
}));

vi.mock('./corner-reads.js', () => ({
  phoneRoomRows: mocks.phoneRoomRows,
  phoneCornerRoomEnrichment: mocks.phoneCornerRoomEnrichment,
}));

vi.mock('../work-board.js', () => ({
  readWorkThread: mocks.readWorkThread,
}));

vi.mock('../rooms-mcp-delivery.js', () => ({
  readMemberDeliveries: mocks.readMemberDeliveries,
}));

vi.mock('./message-decoration.js', () => ({
  phoneDecorateCornerOpenCards: mocks.phoneDecorateCornerOpenCards,
  phoneDecorateMessageCards: mocks.phoneDecorateMessageCards,
}));

vi.mock('./chat-links.js', () => ({
  phoneRoomChatLinks: mocks.phoneRoomChatLinks,
}));

vi.mock('./message-enrichment.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./message-enrichment.js')>();
  return {
    ...actual,
    phoneAttachmentFacts: mocks.phoneAttachmentFacts,
    phoneProjectRoomMessages: (...args: Parameters<typeof actual.phoneProjectRoomMessages>) => {
      mocks.projectCalls += 1;
      return actual.phoneProjectRoomMessages(...args);
    },
  };
});

import { phoneReadRoom } from './room-read.js';

const ORIGIN = 'https://server.usebeeline.app';
const VIEWER_ID = 'a'.repeat(64);
const AGENT_ID = 'b'.repeat(64);
const MEDIA_ID = '11111111-1111-4111-8111-111111111111';
const DELETED_MEDIA_ID = '22222222-2222-4222-8222-222222222222';
const TOOL_MEDIA_ID = '33333333-3333-4333-8333-333333333333';

function makeMessage(overrides: Partial<MessageRow> = {}): MessageRow {
  return {
    id: 'msg-1',
    room_id: 'corner-1',
    author_id: VIEWER_ID,
    author_kind: 'human',
    author_name: 'Maya',
    author_handle: 'maya',
    author_avatar: null,
    author_face: null,
    text: 'Check this screenshot',
    presentation: 'message',
    attachments: [
      { url: `/v1/media/${MEDIA_ID}`, name: 'shot.png', mimeType: 'image/png', size: 1024 },
    ],
    tagged_ids: [],
    reply_to_message_id: null,
    root_message_id: null,
    request_id: null,
    turn_id: null,
    agent_model: null,
    activity: null,
    durable_fact: null,
    card_type: null,
    card: null,
    system_event: null,
    created_at: new Date('2026-01-01T00:00:10.000Z'),
    ...overrides,
  };
}

function makeBaseRows(isCorner: boolean): RoomReadRow {
  const created = new Date('2026-01-01T00:00:00.000Z');
  return {
    starter_onboarding_pending: false,
    coverage: {
      seq: '42',
      visible_count: 2,
      tail_id: 'msg-1',
      msg_seq_sum: '84',
      turn_count: 1,
      turn_seq_sum: '42',
    },
    room: {
      id: isCorner ? 'corner-1' : 'room-1',
      workspace_id: 'ws-1',
      parent_id: isCorner ? 'room-1' : null,
      name: isCorner ? 'fast-read-thread' : 'beeline',
      about: null,
      visibility: 'private',
      reviewer_agent_id: null,
      archived_at: null,
      created_at: created,
      updated_at: created,
      repository_key: 'github:123',
      repository_name: 'beeline',
      repository_remote: 'https://github.com/org/beeline',
      repository_target_branch: 'main',
      repository_updated_at: created,
      repository_icon: null,
      repository_resolution: 'repository',
      github_installation_id: '99',
      viewer_push_muted: false,
      workspace_role: 'owner',
      leave_deletes_room: false,
      read_cursor: null,
    },
    members: [
      {
        id: VIEWER_ID,
        kind: 'human',
        name: 'Maya',
        handle: 'maya',
        avatar: null,
        face_id: null,
        role: 'owner',
        presence_body: null,
        presence_updated_at: null,
      },
      {
        id: AGENT_ID,
        kind: 'agent',
        name: 'Crayon',
        handle: 'crayon',
        avatar: null,
        face_id: null,
        mcp_client: { name: 'external', redirects: [] },
        role: 'member',
        presence_body: null,
        presence_updated_at: null,
      },
    ],
    turns: [],
    pending_commands: [],
    transcript: [
      makeMessage({ id: 'msg-1', room_id: isCorner ? 'corner-1' : 'room-1' }),
      makeMessage({
        id: 'msg-deleted',
        room_id: isCorner ? 'corner-1' : 'room-1',
        deleted_at: new Date('2026-01-01T00:00:11.000Z'),
        attachments: [
          { url: `/v1/media/${DELETED_MEDIA_ID}`, name: 'gone.png', mimeType: 'image/png', size: 10 },
        ],
      }),
    ],
    activity: [],
    corner: isCorner
      ? {
          parent: {
            id: 'room-1',
            workspace_id: 'ws-1',
            parent_id: null,
            name: 'beeline',
            about: null,
            visibility: 'private',
            reviewer_agent_id: null,
            archived_at: null,
            created_at: created,
            updated_at: created,
            repository_key: 'github:123',
            repository_name: 'beeline',
            repository_remote: 'https://github.com/org/beeline',
            repository_target_branch: 'main',
            repository_updated_at: created,
            repository_icon: null,
            repository_resolution: 'repository',
            github_installation_id: '99',
          },
          facts: {
            objective: 'Single-pass corner read',
            locked: false,
            owner_agent_id: AGENT_ID,
            lifecycle: { lifecycle: 'active', checks: 'passing' },
          },
          owed: null,
          brief: null,
          briefing: [
            makeMessage({
              id: 'brief-1',
              room_id: 'room-1',
              attachments: [],
              text: 'Parent context',
            }),
          ],
          tools: [
            makeMessage({
              id: 'tool-1',
              room_id: 'corner-1',
              presentation: 'activity',
              attachments: [
                { url: `/v1/media/${TOOL_MEDIA_ID}`, name: 'trace.png', mimeType: 'image/png', size: 50 },
              ],
              activity: [{ kind: 'tool', name: 'read_file' }],
            }),
          ],
        }
      : null,
  } as unknown as RoomReadRow;
}

function makeCtx(): PhoneContext {
  return {
    publicOrigin: ORIGIN,
    database: { query: vi.fn() },
    enrichmentDatabase: { query: vi.fn() },
  } as unknown as PhoneContext;
}

describe('phoneReadRoom single-pass projection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.projectCalls = 0;
    mocks.readWorkThread.mockResolvedValue([{ id: 'work-1', title: 'Task' }]);
    mocks.readMemberDeliveries.mockResolvedValue(new Map([[AGENT_ID, { status: 'connected' }]]));
  });

  it('projects corner transcript once and preserves enrichment, coverageWatermark, chatLinks, and attachments', async () => {
    const rows = makeBaseRows(true);
    mocks.phoneRoomRows.mockResolvedValue(rows);
    mocks.phoneCornerRoomEnrichment.mockResolvedValue({
      presence: [
        {
          id: AGENT_ID,
          presence_body: { status: 'online', observedAt: 1_700_000_000, held: true },
          presence_updated_at: new Date(),
        },
      ],
      tags: [{ id: 'msg-1', tagged_ids: [AGENT_ID] }],
      bookmarks: [{ message_id: 'msg-1' }],
      reports: [{ trigger_message_id: 'msg-1' }],
      attachmentFacts: {
        expired: new Set<string>(),
        artifacts: new Map([
          [
            MEDIA_ID,
            {
              mimeType: 'image/png',
              size: 1024,
              author: 'maya',
              width: 800,
              height: 600,
            },
          ],
          [
            TOOL_MEDIA_ID,
            {
              mimeType: 'image/png',
              size: 50,
              author: 'crayon',
              width: 200,
              height: 100,
            },
          ],
        ]),
      },
      allow_auto_merge: true,
    });

    const view = await phoneReadRoom(makeCtx(), 'corner-1', VIEWER_ID);

    expect(view).not.toBeNull();
    // Transcript projected exactly ONCE (not twice!) for corner reads.
    expect(mocks.projectCalls).toBe(1);
    expect(mocks.phoneCornerRoomEnrichment).toHaveBeenCalledTimes(1);
    // Minimal enrichment inputs exclude deleted rows and normalize relative media URLs.
    const enrichmentInput = mocks.phoneCornerRoomEnrichment.mock.calls[0]![3] as {
      messages: Array<{ attachments?: Array<{ url: string }> }>;
      toolRows: Array<{ attachments?: Array<{ url: string }> }>;
    };
    expect(enrichmentInput.messages.flatMap((m) => m.attachments?.map((a) => a.url) ?? [])).toEqual([
      `${ORIGIN}/v1/media/${MEDIA_ID}`,
    ]);
    expect(enrichmentInput.toolRows.flatMap((m) => m.attachments?.map((a) => a.url) ?? [])).toEqual([
      `${ORIGIN}/v1/media/${TOOL_MEDIA_ID}`,
    ]);
    // Preserves identical RoomView fields: coverageWatermark, chatLinks, enriched tags/bookmarks/reports,
    // presence + delivery, repository allowAutoMerge, toolRows, briefing, workItem.
    expect(view!.coverageWatermark).toBeTruthy();
    expect(view!.chatLinks).toEqual({
      messages: [{ id: 'msg-1', roomId: 'room-1', preview: 'hello' }],
      threads: [],
    });
    expect(view!.workItem).toEqual({ id: 'work-1', title: 'Task' });
    expect(view!.repository?.allowAutoMerge).toBe(true);
    const msg = view!.messages.find((m) => m.id === 'msg-1');
    expect(msg).toMatchObject({
      mentionPubkeys: [AGENT_ID],
      bookmarked: true,
      feedbackReported: true,
    });
    expect(msg?.attachments?.[0]).toMatchObject({
      url: `${ORIGIN}/v1/media/${MEDIA_ID}`,
      width: 800,
      height: 600,
    });
    expect(view!.toolRows?.[0]?.attachments?.[0]).toMatchObject({
      url: `${ORIGIN}/v1/media/${TOOL_MEDIA_ID}`,
      width: 200,
      height: 100,
    });
    const agentMember = view!.members.find((m) => m.identity.pubkey === AGENT_ID);
    expect(agentMember?.presence?.status).toBe('online');
    expect(agentMember?.delivery).toEqual({ status: 'connected' });
  });

  it('projects non-corner chat transcript once and skips corner enrichment', async () => {
    const rows = makeBaseRows(false);
    mocks.phoneRoomRows.mockResolvedValue(rows);

    const view = await phoneReadRoom(makeCtx(), 'room-1', VIEWER_ID);

    expect(view).not.toBeNull();
    expect(mocks.projectCalls).toBe(1);
    expect(mocks.phoneCornerRoomEnrichment).not.toHaveBeenCalled();
    expect(mocks.phoneAttachmentFacts).toHaveBeenCalledTimes(1);
    expect(view!.coverageWatermark).toBeTruthy();
    expect(view!.chatLinks).toBeDefined();
  });

  it('projects corner transcript once when optional corner enrichment degrades to undefined', async () => {
    const rows = makeBaseRows(true);
    mocks.phoneRoomRows.mockResolvedValue(rows);
    mocks.phoneCornerRoomEnrichment.mockResolvedValue(undefined);

    const view = await phoneReadRoom(makeCtx(), 'corner-1', VIEWER_ID);

    expect(view).not.toBeNull();
    expect(mocks.projectCalls).toBe(1);
    expect(view!.messages.find((m) => m.id === 'msg-1')).toBeDefined();
    expect(view!.coverageWatermark).toBeTruthy();
  });
});
