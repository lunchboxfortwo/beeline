import { readWorkItem } from './work-board.js';
import { readRoomChatLinks } from './chat-links.js';
import { isAgentAccessPolicy } from './agent-access.js';
import { ROOM_VIEW_AGENT_LIMIT, ROOM_VIEW_BRIEFING_LIMIT, ROOM_VIEW_CHAT_LIMIT, ROOM_VIEW_MEMBER_LIMIT, ROOM_VIEW_MESSAGE_LIMIT, ROOM_VIEW_TOOL_ROW_LIMIT, ROOM_VIEW_WORKSPACE_LIMIT, WORKSPACE_MEMBER_PAGE_SIZE, type AgentAccessView, type AgentComposerCommand, type AgentModelConfigOption, type AgentModelSelection, type AgentYoloView, type ChatListUnavailable, type ChatListView, type CornerLifecycleView, type CornerListItem, type CornerListView, type RoomRepositoryView, type RoomView, type WorkspaceListView, type WorkspaceManagedRoomView, type WorkspaceMemberListView, type WorkspaceView } from './phone-types.js';
import { record, oneOf, integer, readList, githubUrl, nonempty, SHA1, field, readHeader, readIdentity, readIdentityOnly, hex64, uuid, requireList, httpUrl, readNewestList, readViewer, readMember, readWatchFilters, readPlan, readWorkspaceAgent, readCoverageWatermark } from './phone-guards.js';
import { readWorkspaceMemberGrantView } from './agent-grant-views.js';
import { CORNER_STATES, readCornerWaitingDetails, readLatest, readScopedMessage, readAgentTurn, readPendingAgentCommand, readRoomViewMessage, readWorkspace, readChat, readChatCorner } from './phone-guards-read-choice-card.js';



function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function optionalBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

function readCheck(
  value: unknown,
): NonNullable<NonNullable<CornerLifecycleView['checksSummary']>['checks']>[number] | null {
  const item = record(value);
  const status = oneOf(item?.status, ['pending', 'passed', 'failed', 'cancelled', 'skipped', 'neutral']);
  if (!item || !nonempty(item.name) || !status) return null;
  return {
    name: item.name,
    status,
    ...field('conclusion', typeof item.conclusion === 'string' ? item.conclusion : undefined),
    ...field('url', httpUrl(item.url) ? item.url : undefined),
  };
}

function readCornerLifecycle(value: unknown): CornerLifecycleView | null {
  const item = record(value);
  if (!item) return null;
  const mergeQueue = record(item.mergeQueue);
  const checksSummary = record(item.checksSummary);
  const summaryStatus = oneOf(checksSummary?.status, ['passing', 'failing', 'pending', 'unknown']);
  const projectedSummary =
    checksSummary &&
    summaryStatus &&
    integer(checksSummary.total) &&
    integer(checksSummary.updatedAt)
      ? {
          status: summaryStatus,
          total: checksSummary.total,
          failing: Array.isArray(checksSummary.failing)
            ? checksSummary.failing.filter((entry): entry is string => typeof entry === 'string')
            : [],
          updatedAt: checksSummary.updatedAt,
          checks: readList(checksSummary.checks, readCheck, 200) ?? [],
        }
      : undefined;
  const pr = record(item.pr);
  const projectedPr =
    pr &&
    integer(pr.number) &&
    pr.number > 0 &&
    githubUrl(pr.url) &&
    nonempty(pr.title) &&
    nonempty(pr.targetBranch) &&
    typeof pr.headSha === 'string' &&
    SHA1.test(pr.headSha)
      ? {
          number: pr.number,
          url: pr.url,
          title: pr.title,
          targetBranch: pr.targetBranch,
          headSha: pr.headSha,
          ...field('mergeability', oneOf(pr.mergeability, ['clean', 'dirty', 'draft', 'unknown', 'other'])),
          ...field('baseSha', optionalString(pr.baseSha)),
          ...field('mergedAt', optionalString(pr.mergedAt)),
          ...field('mergedBy', optionalString(pr.mergedBy)),
        }
      : undefined;
  return {
    lifecycle: oneOf(item.lifecycle, ['working', 'in-review', 'unknown', 'done']) ?? 'unknown',
    checks: oneOf(item.checks, ['passing', 'failing', 'pending', 'unknown']) ?? 'unknown',
    ...field('mergeQueue', mergeQueue && typeof mergeQueue.headSha === 'string' && SHA1.test(mergeQueue.headSha)
      ? { headSha: mergeQueue.headSha,
          ...field('combinedSha', typeof mergeQueue.combinedSha === 'string' && SHA1.test(mergeQueue.combinedSha)
            ? mergeQueue.combinedSha : undefined) } : undefined),
    ...field('branch', optionalString(item.branch)),
    ...field('outcome', oneOf(item.outcome, ['landed', 'abandoned'])),
    ...field('reason', optionalString(item.reason)),
    ...field('checksSummary', projectedSummary),
    ...field('pr', projectedPr),
  };
}


function readCorner(value: unknown): CornerListItem | null {
  const item = record(value);
  const corner = readHeader(item?.corner);
  const lifecycle = readCornerLifecycle(item?.lifecycle) ?? {
    lifecycle: 'unknown' as const,
    checks: 'unknown' as const,
  };
  const state = oneOf(item?.state, CORNER_STATES);
  if (!item || !corner || !state) return null;
  const initiator = readIdentity(item.initiator);
  return {
    corner,
    lifecycle,
    state,
    ...readCornerWaitingDetails(item),
    ...field('stateAt', integer(item.stateAt) ? item.stateAt : undefined),
    ...field('closedAt', integer(item.closedAt) ? item.closedAt : undefined),
    ...field('initiator', initiator && initiator.kind === 'human' ? initiator : undefined),
    ...field('agent', readIdentityOnly(item.agent)),
    ...field(
      'briefRevision',
      integer(item.briefRevision) && item.briefRevision > 0 ? item.briefRevision : undefined,
    ),
    ...field('latestMessage', readLatest(item.latestMessage)),
  };
}


function readRepository(value: unknown): RoomRepositoryView | null {
  const item = record(value);
  if (
    !item ||
    !nonempty(item.key) ||
    !nonempty(item.name) ||
    !nonempty(item.remote) ||
    !nonempty(item.targetBranch) ||
    !integer(item.updatedAt) ||
    typeof item.githubEventsEnabled !== 'boolean'
  ) {
    return null;
  }
  return {
    key: item.key,
    name: item.name,
    remote: item.remote,
    targetBranch: item.targetBranch,
    updatedAt: item.updatedAt,
    githubEventsEnabled: item.githubEventsEnabled,
    ...field(
      'githubInstallationId',
      integer(item.githubInstallationId) ? item.githubInstallationId : undefined,
    ),
    ...field(
      'allowAutoMerge',
      optionalBoolean(item.allowAutoMerge),
    ),
  };
}


function readDirectMessage(
  value: unknown,
  viewerPubkey: string,
): { readonly participants: readonly [string, string] } | undefined {
  const item = record(value);
  if (!item || !Array.isArray(item.participants) || item.participants.length !== 2)
    return undefined;
  const left = item.participants[0];
  const right = item.participants[1];
  if (!hex64(left) || !hex64(right)) return undefined;
  if (left >= right || (left !== viewerPubkey && right !== viewerPubkey)) return undefined;
  return { participants: [left, right] };
}


export function readModelSelection(value: unknown): AgentModelSelection | undefined {
  const item = record(value);
  if (!item) return undefined;
  return {
    ...field('model', optionalString(item.model)),
    ...field('effort', optionalString(item.effort)),
  };
}


export function readModelOption(value: unknown): AgentModelConfigOption | null {
  const item = record(value);
  if (!item || !nonempty(item.id) || !nonempty(item.category)) return null;
  const options = readList(item.options, (candidate) => {
    const option = record(candidate);
    if (!option || !nonempty(option.id)) return null;
    return {
      id: option.id,
      ...field('name', optionalString(option.name)),
      ...field(
        'description',
        optionalString(option.description),
      ),
    };
  });
  if (!options) return null;
  return {
    id: item.id,
    category: item.category,
    options,
    ...field('currentValue', optionalString(item.currentValue)),
  };
}


export function readComposerCommand(value: unknown): AgentComposerCommand | null {
  const item = record(value);
  if (!item || !nonempty(item.name)) return null;
  return {
    name: item.name,
    ...field('description', nonempty(item.description) ? item.description : undefined),
    ...field('inputHint', nonempty(item.inputHint) ? item.inputHint : undefined),
  };
}


export function readAgentYolo(value: unknown): AgentYoloView | null {
  const item = record(value);
  const setBy = record(item?.setBy);
  if (!item || typeof item.enabled !== 'boolean' || typeof item.canChange !== 'boolean')
    return null;
  return {
    enabled: item.enabled,
    canChange: item.canChange,
    ...field('forcedOff', optionalBoolean(item.forcedOff)),
    ...field('setBy', setBy && typeof setBy.name === 'string' ? { name: setBy.name } : undefined),
    ...field('setAt', integer(item.setAt) ? item.setAt : undefined),
  };
}


export function readAgentAccess(value: unknown): AgentAccessView | null {
  const item = record(value);
  const owner = record(item?.owner);
  if (!item || !isAgentAccessPolicy(item.policy) || typeof item.canChange !== 'boolean')
    return null;
  return {
    policy: item.policy,
    canChange: item.canChange,
    ...field(
      'owner',
      owner && typeof owner.id === 'string' && typeof owner.name === 'string'
        ? {
            id: owner.id,
            name: owner.name,
            ...field('handle', optionalString(owner.handle)),
          }
        : undefined,
    ),
  };
}


function readManagedRoom(value: unknown): WorkspaceManagedRoomView | null {
  const item = record(value);
  if (
    !item ||
    !uuid(item.id) ||
    typeof item.name !== 'string' ||
    (item.visibility !== 'public' && item.visibility !== 'invite-only') ||
    !integer(item.createdAt)
  ) {
    return null;
  }
  return {
    id: item.id,
    name: item.name,
    visibility: item.visibility,
    createdAt: item.createdAt,
  };
}


function readCornerBrief(value: unknown): NonNullable<RoomView['cornerBrief']> | null {
  const item = record(value);
  if (!item || !integer(item.revision) || item.revision < 1 || typeof item.spec !== 'string')
    return null;
  const attachments = requireList(item.attachments, (candidate) => {
    const file = record(candidate);
    if (
      !file ||
      typeof file.title !== 'string' ||
      typeof file.purpose !== 'string' ||
      typeof file.required !== 'boolean' ||
      !httpUrl(file.url)
    )
      return null;
    return { title: file.title, purpose: file.purpose, required: file.required, url: file.url };
  });
  if (!attachments) return null;
  const approval = record(item.approval);
  return {
    ...field('authorHandle', optionalString(item.authorHandle)),
    revision: item.revision,
    spec: item.spec,
    attachments,
    ...field(
      'approval',
      approval &&
        hex64(approval.sourceMessageId) &&
        typeof approval.text === 'string' &&
        typeof approval.approverName === 'string'
        ? {
            sourceMessageId: approval.sourceMessageId,
            text: approval.text,
            approverName: approval.approverName,
          }
        : undefined,
    ),
  };
}


export function readRoomView(value: unknown): RoomView | null {
  const item = record(value);
  const room = readHeader(item?.room);
  if (!item || !room) return null;
  const messages = readNewestList(
    item.messages,
    (candidate) => readScopedMessage(candidate, room.id),
    ROOM_VIEW_MESSAGE_LIMIT,
  );
  if (!messages) return null;
  const viewer = readViewer(item.viewer);
  return {
    room,
    ...(Array.isArray(item.unavailableEnrichment) ? { unavailableEnrichment: item.unavailableEnrichment.filter(
      (key): key is 'readCursor' | 'presence' | 'tags' => key === 'readCursor' || key === 'presence' || key === 'tags',
    ) } : {}),
    ...field('workItem',readWorkItem(item.workItem)),
    messages,
    ...(item.historyComplete === true && messages.length < ROOM_VIEW_MESSAGE_LIMIT
      ? { historyComplete: true as const } : {}),
    ...field('chatLinks', readRoomChatLinks(item.chatLinks)),
    ...field(
      'leaveDeletesRoom',
      optionalBoolean(item.leaveDeletesRoom),
    ),
    members: readList(item.members, readMember, ROOM_VIEW_MEMBER_LIMIT) ?? [],
    latestAgentTurns: readList(item.latestAgentTurns, readAgentTurn, ROOM_VIEW_AGENT_LIMIT) ?? [],
    pendingAgentCommands:
      readList(item.pendingAgentCommands, readPendingAgentCommand, ROOM_VIEW_AGENT_LIMIT) ?? [],
    viewer,
    repositoryResolution: oneOf(item.repositoryResolution, ['repository', 'none', 'unverified']) ?? 'unverified',
    watchFilters: readWatchFilters(item.watchFilters),
    ...field(
      'toolRows',
      readNewestList(
        item.toolRows,
        (candidate) => readScopedMessage(candidate, room.id),
        ROOM_VIEW_TOOL_ROW_LIMIT,
      ),
    ),
    ...field('directMessage', readDirectMessage(item.directMessage, viewer.identity.pubkey)),
    ...field('parent', readHeader(item.parent)),
    ...field('cornerOpenerAgentId', hex64(item.cornerOpenerAgentId) ? item.cornerOpenerAgentId : undefined),
    ...field('briefing', readList(item.briefing, readRoomViewMessage, ROOM_VIEW_BRIEFING_LIMIT)),
    ...field('cornerPlan', readPlan(item.cornerPlan)),
    ...(item.hasCornerBrief === true ? { hasCornerBrief: true as const } : {}),
    ...field('cornerBrief', readCornerBrief(item.cornerBrief)),
    ...field('repository', readRepository(item.repository)),
    ...field('cornerLifecycle', readCornerLifecycle(item.cornerLifecycle)),
    ...field('cornerLocked', optionalBoolean(item.cornerLocked)),
    ...field('cornerOwed', optionalBoolean(item.cornerOwed)),
    ...field('coverageWatermark', readCoverageWatermark(item.coverageWatermark)),
  };
}


export function isRoomView(value: unknown): value is RoomView {
  return readRoomView(value) !== null;
}


export function readWorkspaceListView(value: unknown): WorkspaceListView | null {
  const item = record(value);
  const viewer = readIdentity(item?.viewer);
  const workspaces = requireList(item?.workspaces, readWorkspace, ROOM_VIEW_WORKSPACE_LIMIT);
  if (!item || !viewer || !workspaces) return null;
  return {
    workspaces,
    viewer,
    truncated: optionalBoolean(item.truncated) ?? false,
    watchFilters: readWatchFilters(item.watchFilters),
    ...field(
      'deletedNotices',
      readList(item.deletedNotices, (candidate) => {
        const notice = record(candidate);
        if (!notice || !uuid(notice.workspaceId) || typeof notice.workspaceName !== 'string') {
          return null;
        }
        return { workspaceId: notice.workspaceId, workspaceName: notice.workspaceName };
      }),
    ),
  };
}


export function isWorkspaceListView(value: unknown): value is WorkspaceListView {
  return readWorkspaceListView(value) !== null;
}


export function readWorkspaceView(value: unknown): WorkspaceView | null {
  const item = record(value);
  const workspace = readWorkspace(item?.workspace);
  const rawWorkspace = record(item?.workspace);
  if (!item || !workspace) return null;
  const managerSettings = record(item.managerSettings);
  const projectedManager =
    managerSettings &&
    (managerSettings.visibility === 'public' || managerSettings.visibility === 'invite-only')
      ? {
          visibility: managerSettings.visibility as 'public' | 'invite-only',
          ...field('allowFixSweep', optionalBoolean(managerSettings.allowFixSweep)),
          ...field('rooms', readList(managerSettings.rooms, readManagedRoom, ROOM_VIEW_CHAT_LIMIT)),
          ...field(
            'roomsTruncated',
            typeof managerSettings.roomsTruncated === 'boolean'
              ? managerSettings.roomsTruncated
              : undefined,
          ),
        }
      : undefined;
  return {
    workspace: {
      ...workspace,
      createdAt: integer(rawWorkspace?.createdAt) ? Number(rawWorkspace.createdAt) : 0,
      ...field('about', optionalString(rawWorkspace?.about)),
    },
    members: readList(item.members, readMember, WORKSPACE_MEMBER_PAGE_SIZE) ?? [],
    agents: readList(item.agents, readWorkspaceAgent, WORKSPACE_MEMBER_PAGE_SIZE) ?? [],
    membersTruncated: optionalBoolean(item.membersTruncated) ?? false,
    agentsTruncated: optionalBoolean(item.agentsTruncated) ?? false,
    viewer: readViewer(item.viewer),
    watchFilters: readWatchFilters(item.watchFilters),
    ...field('managerSettings', projectedManager),
    ...field('peopleTotal', integer(item.peopleTotal) ? item.peopleTotal : undefined),
    ...field('agentTotal', integer(item.agentTotal) ? item.agentTotal : undefined),
  };
}


export function isWorkspaceView(value: unknown): value is WorkspaceView {
  return readWorkspaceView(value) !== null;
}


export function readWorkspaceMemberListView(value: unknown): WorkspaceMemberListView | null {
  const item = record(value);
  if (!item) return null;
  const members = requireList(item.members, readMember, WORKSPACE_MEMBER_PAGE_SIZE);
  const agents = requireList(item.agents, readWorkspaceAgent, WORKSPACE_MEMBER_PAGE_SIZE);
  if (!members || !agents) return null;
  return {
    members,
    agents,
    membersTruncated: optionalBoolean(item.membersTruncated) ?? false,
    agentsTruncated: optionalBoolean(item.agentsTruncated) ?? false,
    ...field('viewer', item.viewer ? readViewer(item.viewer) : undefined),
    ...field('grants', readList(item.grants, readWorkspaceMemberGrantView)),
    ...field('peopleTotal', integer(item.peopleTotal) ? item.peopleTotal : undefined),
    ...field('agentTotal', integer(item.agentTotal) ? item.agentTotal : undefined),
  };
}


export function isWorkspaceMemberListView(value: unknown): value is WorkspaceMemberListView {
  return readWorkspaceMemberListView(value) !== null;
}


export function readChatListView(value: unknown): ChatListView | null {
  const item = record(value);
  const workspace = readWorkspace(item?.workspace);
  const viewer = readIdentity(item?.viewer);
  if (!item || !workspace || !viewer) return null;
  const chats = requireList(item.chats, readChat, ROOM_VIEW_CHAT_LIMIT);
  if (!chats) return null;
  return {
    workspace,
    chats,
    viewer,
    truncated: optionalBoolean(item.truncated) ?? false,
    ...field(
      'unavailable',
      Array.isArray(item.unavailable)
        ? item.unavailable.filter(
            (entry): entry is ChatListUnavailable => entry === 'unread' || entry === 'corners',
          )
        : undefined,
    ),
    watchFilters: readWatchFilters(item.watchFilters),
    ...field('joinable', readList(item.joinable, readJoinableChat, ROOM_VIEW_CHAT_LIMIT)),
  };
}


/** A public chat the viewer may join; an unreadable row is dropped, never invented. */
function readJoinableChat(value: unknown): NonNullable<ChatListView['joinable']>[number] | null {
  const item = record(value);
  if (!item || !uuid(item.id) || typeof item.name !== 'string' || !integer(item.memberCount)) return null;
  return { id: item.id, name: item.name, memberCount: item.memberCount };
}


/** @public The phone push-prefetch boundary consumes this guard through the client facade. */
export function isChatListView(value: unknown): value is ChatListView {
  return readChatListView(value) !== null;
}


function readCornerSummary(value: unknown): CornerListView['summary'] {
  const item = record(value);
  if (!item) return undefined;
  const openCorners = readList(item.openCorners, readChatCorner);
  const counts = [item.cornerCount, item.waitingCornerCount, item.mineCornerCount];
  if (!openCorners || !counts.every(integer)) return undefined;
  return {
    cornerCount: item.cornerCount as number,
    waitingCornerCount: item.waitingCornerCount as number,
    mineCornerCount: item.mineCornerCount as number,
    openCorners,
  };
}


export function readCornerListView(value: unknown): CornerListView | null {
  const item = record(value);
  const room = readHeader(item?.room);
  if (!item || !room) return null;
  const corners = requireList(item.corners, readCorner);
  if (!corners) return null;
  return {
    room,
    corners,
    ...field(
      'nextArchived',
      typeof item.nextArchived === 'string' && item.nextArchived.length <= 128
        ? item.nextArchived
        : undefined,
    ),
    ...field('archivedCount', typeof item.archivedCount === 'number' && Number.isSafeInteger(item.archivedCount) && item.archivedCount >= 0 ? item.archivedCount : undefined),
    ...field('nextOpen', typeof item.nextOpen === 'string' && item.nextOpen.length <= 128
      ? item.nextOpen : undefined),
    ...field('summary', readCornerSummary(item.summary)),
    viewer: readViewer(item.viewer),
    watchFilters: readWatchFilters(item.watchFilters),
  };
}


export function isCornerListView(value: unknown): value is CornerListView {
  return readCornerListView(value) !== null;
}

export { readRoomHistoryView, readMessageSearchView, readRoomHistoryOutline } from './phone-guards-history.js';
