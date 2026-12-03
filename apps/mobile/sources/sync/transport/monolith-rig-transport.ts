import { clientResetGeneration } from '@/sync/client-reset';
import type {
  AgentMessageWriteResult,
  AttachmentReference,
  KnownMessageReference,
  PhoneOperationMap,
  RoomRepositoryResult,
  RoomViewActivity,
} from '@beeline/api-contract/phone';
import type { NostrEvent } from '@beeline/nostr';
import { getRandomBytes } from 'expo-crypto';
import type { Identity } from '@/auth/buzz-identity-storage';
import { monolithSession, MONOLITH_REQUEST_TIMEOUT_MS } from '@/auth/monolith-session';
import type { AgentModelConfigInput } from '@/buzz/agent-model-picker';
import { publishOpenedRoom } from '@/buzz/opened-room-cache';
import { preparedMessageOperation } from '@/buzz/prepared-message-operation';
import type { RepoCandidate, RoomRepositoryInput } from '@/buzz/room-repo-picker';
import { getBuzzRuntimeConfig } from '@/buzz/runtime-config';
import { currentSurfaceStamp } from '@/buzz/surface-clock';
import { sharedLiveConnection } from './live-connection';
import { monolithPhoneOperation } from './monolith-operation';
import type { MonolithSurfaceEvent } from './phone-live-events';

type WritePermissionDecision = 'allow' | 'deny';

export type AgentActivityItem = Omit<RoomViewActivity, 'operation'> & {
  id?: string;
  toolKind?: string;
};

type MessageSubmitInput = {
  sessionId: string;
  text: string;
  attachments?: AttachmentReference[];
};

export type MediaUploader = Pick<MonolithRigTransport, 'uploadMedia'>;

function eventId(): string {
  return [...getRandomBytes(32)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

export class MonolithRigTransport {
  private readonly baseUrl = getBuzzRuntimeConfig().monolithUrl;
  constructor(private readonly identity: Identity) {}

  async createRoom(
    name: string,
    options: {
      communityId: string;
      visibility?: 'public' | 'invite-only';
      repository?: RepoCandidate;
      onPublished?: () => void;
    },
  ): Promise<string> {
    const repositoryId = options.repository
      ? Number(/^github:(\d+)$/.exec(options.repository.key)?.[1])
      : undefined;
    if (options.repository && !Number.isSafeInteger(repositoryId)) {
      throw new Error('Installed repository has an invalid key');
    }
    const result = await this.operation('createRoom', {
      workspaceId: options.communityId,
      name,
      ...(options.visibility ? { visibility: options.visibility } : {}),
      ...(repositoryId !== undefined ? { repositoryId } : {}),
    });
    options.onPublished?.();
    return result.id;
  }

  renameChannel(roomId: string, name: string) {
    return this.operation('updateRoom', { roomId, name });
  }
  renameCommunity(workspaceId: string, name: string) {
    return this.operation('updateWorkspace', { workspaceId, name });
  }
  setCommunityAvatar(workspaceId: string, avatar: string) {
    return this.operation('updateWorkspace', { workspaceId, avatar });
  }
  setCommunityVisibility(workspaceId: string, visibility: 'public' | 'invite-only') {
    return this.operation('updateWorkspace', { workspaceId, visibility });
  }
  setAgentSoul(
    workspaceId: string,
    agentId: string,
    soul: { handle?: string; soul: string; avatarSeed: string; avatar?: string },
  ) {
    return this.operation('updateAgentSoul', {
      workspaceId,
      agentId,
      ...(soul.handle !== undefined ? { handle: soul.handle } : {}),
      instructions: soul.soul,
      avatarSeed: soul.avatarSeed,
      ...(soul.avatar ? { avatar: soul.avatar } : {}),
    });
  }
  setAgentModelConfig(workspaceId: string, agentId: string, selection: AgentModelConfigInput) {
    return this.operation('updateAgentModelSelection', {
      workspaceId,
      agentId,
      ...selection,
    });
  }
  refreshAgentModelCatalog(workspaceId: string, agentId: string) {
    return this.operation('refreshAgentModelCatalog', { workspaceId, agentId });
  }
  removeAgent(workspaceId: string, agentId: string) {
    return this.operation('removeAgent', { workspaceId, agentId });
  }
  async getGlobalPersonProfile(_pubkey?: string) {
    const profile = await this.operation('getManagedIdentity', {});
    return {
      pubkey: profile.personId,
      name: profile.name,
      ...(profile.handle ? { handle: profile.handle } : {}),
      ...(profile.avatar ? { avatar: profile.avatar } : {}),
      updatedAt: 0,
    };
  }
  setGlobalPersonProfile(profile: { name?: string; handle?: string; avatar?: string }) {
    return this.operation('updatePersonProfile', profile);
  }

  operation<Name extends keyof PhoneOperationMap>(
    name: Name,
    input: PhoneOperationMap[Name]['input'],
    options?: { timeoutMs?: number; reconnectOwnedByOutbox?: true },
  ): Promise<PhoneOperationMap[Name]['output']> {
    return monolithPhoneOperation(name, input, options);
  }

  composeMessage(
    input: MessageSubmitInput,
    opts?: { mentionAgent?: string; mentionPubkeys?: string[] },
  ): Promise<NostrEvent> {
    return Promise.resolve(this.prepareMessage(input, opts));
  }

  private prepareMessage(
    input: MessageSubmitInput,
    opts?: { mentionAgent?: string; mentionPubkeys?: string[] },
    extraTags: string[][] = [],
  ): NostrEvent {
    const id = eventId();
    const mentions = [
      ...new Set([
        ...(opts?.mentionPubkeys ?? []),
        ...(opts?.mentionAgent ? [opts.mentionAgent] : []),
      ]),
    ];
    return {
      id,
      pubkey: this.identity.publicKey,
      created_at: Math.floor(Date.now() / 1000),
      kind: 9,
      tags: [
        ['h', input.sessionId],
        ['monolith-attachments', JSON.stringify(input.attachments ?? [])],
        ['monolith-mentions', JSON.stringify(mentions)],
        ...extraTags,
      ],
      content: input.text,
      sig: '',
    };
  }

  composeReplyMessage(
    text: string,
    parent: KnownMessageReference,
    mentionAgent?: string,
    attachments: AttachmentReference[] = [],
    mentionPubkeys: string[] = [],
  ): Promise<NostrEvent> {
    return Promise.resolve(
      this.prepareMessage(
        { sessionId: parent.channelId, text, attachments },
        { mentionAgent, mentionPubkeys },
        [['monolith-parent', parent.eventId]],
      ),
    );
  }

  publishPreparedMessage(
    event: NostrEvent,
    options?: { reconnectOwnedByOutbox?: true },
  ): Promise<AgentMessageWriteResult> {
    const { operation, input } = preparedMessageOperation(event);
    return this.operation(operation, input as never, {
      timeoutMs: MONOLITH_REQUEST_TIMEOUT_MS,
      ...options,
    });
  }

  async uploadMedia(bytes: Uint8Array, mimeType: string): Promise<{
    url: string;
    type?: string;
    size: number;
    sha256?: string;
    thumb?: string;
  }> {
    const response = await monolithSession.fetch(`${this.baseUrl}/v1/phone/media`, {
      method: 'POST',
      headers: { 'content-type': mimeType },
      body: bytes as unknown as BodyInit,
    });
    if (!response.ok) throw new Error(`Media upload failed (${response.status})`);
    const value = (await response.json()) as AttachmentReference;
    return {
      url: value.url,
      type: value.mimeType,
      size: value.size,
      sha256: value.sha256,
      thumb: value.thumbnailUrl,
    };
  }

  surfaceSubscribe(
    filters: readonly { readonly '#h'?: readonly string[]; readonly '#d'?: readonly string[] }[],
    listener: (event: MonolithSurfaceEvent) => void,
  ): Promise<() => void> {
    return sharedLiveConnection().register(filters, listener);
  }

  respondToWritePermission(
    roomId: string,
    permissionId: string,
    requestId: string,
    agentId: string,
    decision: WritePermissionDecision,
    repository: string,
  ) {
    return this.operation('decideWritePermission', {
      roomId,
      permissionId,
      requestId,
      agentId,
      decision,
      repository,
    }).then((value) => value.messageId);
  }
  leaveRoom(roomId: string, confirmDelete = false) {
    return this.operation('leaveRoom', {
      roomId,
      ...(confirmDelete ? { confirmDelete: true as const } : {}),
    }).then(() => undefined);
  }
  closeChat(roomId: string) {
    return this.operation('closeChat', { roomId }).then(() => undefined);
  }
  reopenChat(roomId: string) {
    return this.operation('reopenChat', { roomId }).then(() => undefined);
  }
  deleteRoom(roomId: string) {
    return this.operation('deleteRoom', { roomId }).then(() => undefined);
  }
  deleteAccount() {
    return this.operation('deleteAccount', {}).then(() => undefined);
  }
  resolveDirectMessage(workspaceId: string, participantId: string) {
    return this.operation('resolveDirectMessage', { workspaceId, participantId }).then((result) => ({
      channelId: result.id,
      created: result.created,
    }));
  }
  setCornerLocked(roomId: string, locked: boolean) {
    return this.operation('setCornerLocked', { roomId, locked }).then(() => undefined);
  }
  closeCorner(roomId: string) {
    return this.operation('requestCornerClose', { roomId }).then(() => undefined);
  }
  createHumanCorner(
    roomId: string,
    title: string,
    sourceMessageId?: string,
    titleGenerated?: boolean,
    cornerId?: string,
  ) {
    const generation = clientResetGeneration();
    const stamp = currentSurfaceStamp();
    return this.operation(
      'createHumanCorner',
      {
        roomId,
        title,
        sourceMessageId,
        titleGenerated,
        cornerId,
        includeRoomView: true,
      },
      { timeoutMs: MONOLITH_REQUEST_TIMEOUT_MS },
    ).then((result) => {
      if (result.roomView && generation === clientResetGeneration()) publishOpenedRoom(result.roomView, stamp);
      return result.id;
    });
  }
  roomRepositorySet(roomId: string, input: RoomRepositoryInput): Promise<RoomRepositoryResult> {
    return this.operation('setRoomRepository', {
      roomId,
      key: input.key,
      name: input.name,
      remote: input.remote,
      targetBranch: input.targetBranch ?? 'main',
      githubInstallationId: input.githubInstallationId,
    });
  }
  roomTargetBranchSet(roomId: string, targetBranch: string): Promise<RoomRepositoryResult> {
    return this.operation('setRoomTargetBranch', {
      roomId,
      targetBranch,
    });
  }
  roomRepositoryRemove(roomId: string): Promise<void> {
    return this.operation('removeRoomRepository', { roomId }).then(() => undefined);
  }
  async workspaceGitHubAccess(options: { refresh?: boolean } = {}) {
    const value = await this.operation('listGitHubRepositories', { ...options, includeAccount: true });
    const installations = [...(value.installations ?? [])];
    return {
      installed: value.installed,
      installations,
      githubReconnectNeeded: value.githubReconnectNeeded === true,
      candidates: value.repositories.map((repo) => {
        const owner = installations.find((item) => item.installationId === repo.installationId);
        return {
          key: `github:${repo.id}`,
          name: repo.fullName,
          remote: `git://github.com/${repo.fullName}`,
          githubInstallationId: repo.installationId,
          defaultBranch: repo.defaultBranch,
          avatarUrl: owner?.accountAvatarUrl,
          faviconUrl: owner?.faviconUrl,
          private: repo.private,
        };
      }),
    };
  }
  githubInstallationStart(redirectUri: string, installationId?: number) {
    return this.operation('beginGitHubInstallation', {
      redirectUri,
      ...(installationId ? { installationId } : {}),
    }).then((value) => value.url);
  }
  async githubRepositoryCreate(input: {
    installationId: number;
    name: string;
    description?: string;
    private?: boolean;
  }): Promise<RepoCandidate> {
    const repo = await this.operation('createGitHubRepository', input);
    return {
      key: `github:${repo.id}`,
      name: repo.fullName,
      remote: `git://github.com/${repo.fullName}`,
      githubInstallationId: repo.installationId,
      defaultBranch: repo.defaultBranch,
      private: repo.private,
    };
  }
  githubRepositoryAccess(fullName: string) {
    return this.operation('getGitHubRepositoryAccess', { fullName });
  }
}
