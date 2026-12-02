import type React from 'react';
import { Share } from 'react-native';
import * as Haptics from 'expo-haptics';
import { Modal } from '@/modal';
import { appErrorCopy } from '@/buzz/app-error-copy';
import { CORNER_LABEL, ROOM_LABEL } from '@/buzz/vocabulary';
import { installRepositoryCandidate } from '@/buzz/install-repository-candidate';
import {
  readGitHubAccess,
  updateGitHubAccess,
  writeGitHubAccess,
  type GitHubInstallationAccess,
} from '@/buzz/github-access-surface';
import {
  GITHUB_REPOSITORY_SELECTION_INSTRUCTION,
  githubRepositoryLinkagePlan,
  type RepoCandidate,
  type RoomRepository,
} from '@/buzz/room-repo-picker';
import { ownerGrantShareMessage, type OwnerGrantNeeded } from '@/components/buzz/OwnerGrantNeededCard';
import type { ChatDisplayMessage } from '@/buzz/room-view-presentation';
import type { MonolithRigTransport } from '@/sync/transport';

type Setter<T> = React.Dispatch<React.SetStateAction<T>>;
type GitHubAccessScope = Parameters<typeof readGitHubAccess>[1];

export type RoomRepoAccessIssue = {
  fullName: string;
  reason: 'revoked' | 'not_granted';
  installationId?: number;
};

export type ChatRoomRepoContext = {
  decodedId: string;
  activeCommunityId: string | null;
  viewerIsAgent: boolean;
  canManageWorkspace: boolean;
  githubScope: GitHubAccessScope | null;
  transport: MonolithRigTransport | null;
  roomRepository: RoomRepository | null;
  roomRepoAccessIssue: RoomRepoAccessIssue | null;
  openCornerCount: number;
  roomRepoBusy: boolean;
  targetBranchActionId: string | null;
  uncoveredOwnersRef: { current: Set<string> };
  applyRoomRepositoryResult: (
    result: Awaited<ReturnType<MonolithRigTransport['roomRepositorySet']>>,
  ) => void;
  clearRoomRepository: () => void;
  handleAddGitHubAccount: () => Promise<void>;
  handleManageGitHubInstallation: (installation: GitHubInstallationAccess) => Promise<void>;
  setRoomRepoListLoading: Setter<boolean>;
  setRoomRepoError: Setter<string | null>;
  setRoomRepoNotice: Setter<string | null>;
  setRoomRepoBusy: Setter<boolean>;
  setShowRoomRepoPicker: Setter<boolean>;
  setCornerOpenRepoPrompt: Setter<boolean>;
  setOwnerGrant: Setter<OwnerGrantNeeded | null>;
  setRoomRepoAccessIssue: Setter<RoomRepoAccessIssue | null>;
  setTargetBranchActionId: Setter<string | null>;
  setTargetBranchNotice: Setter<{ proposalId: string; text: string } | null>;
};

/**
 * Repository, GitHub installation, and target-branch imperative actions owned
 * 1:1 by `useChatRoomOwner`.
 */
export function createChatRoomRepoActions(ref: { current: ChatRoomRepoContext }) {
  const loadRoomRepoPicker = async (refresh = false) => {
    const s = ref.current;
    if (!s.transport || !s.activeCommunityId || !s.githubScope) return;
    s.setRoomRepoListLoading(true);
    try {
      const access = await readGitHubAccess(s.transport, s.githubScope, refresh);
      s.setRoomRepoError(
        access.githubReconnectNeeded
          ? 'GitHub sign-in expired — reconnect GitHub in Settings to see new repositories.'
          : null,
      );
    } catch (error) {
      if (refresh) throw error;
      const { candidates } = await s.transport.workspaceGitHubAccess();
      await writeGitHubAccess(s.githubScope, {
        installed: false,
        candidates,
        installations: [],
        githubReconnectNeeded: false,
      });
    } finally {
      s.setRoomRepoListLoading(false);
    }
  };

  const applyRoomRepository = async (input: RepoCandidate) => {
    const s = ref.current;
    if (!s.transport || !input.remote || s.roomRepoBusy) return;
    s.setRoomRepoBusy(true);
    s.setRoomRepoError(null);
    try {
      const installed = await installRepositoryCandidate(
        input,
        `/beeline/chat/${encodeURIComponent(s.decodedId)}`,
      );
      if (!installed?.remote) return;
      input = installed;
      if (!input.githubInstallationId) {
        const access = await s.transport.githubRepositoryAccess(input.name).catch(() => undefined);
        if (access && access.accessible === false && access.reason !== 'revoked') {
          s.uncoveredOwnersRef.current.add(input.name.split('/')[0]?.toLowerCase() ?? '');
          if (access.installUrl) {
            s.setOwnerGrant({ repository: input.name, installUrl: access.installUrl });
            return;
          }
        }
      }
      const published = await s.transport.roomRepositorySet(s.decodedId, {
        key: input.key,
        name: input.name,
        remote: installed.remote,
        ...(input.githubInstallationId ? { githubInstallationId: input.githubInstallationId } : {}),
        ...(input.defaultBranch ? { targetBranch: input.defaultBranch } : {}),
        ...(s.activeCommunityId ? { communityId: s.activeCommunityId } : {}),
      });
      s.applyRoomRepositoryResult(published);
      s.setShowRoomRepoPicker(false);
      s.setCornerOpenRepoPrompt(false);
      s.setOwnerGrant(null);
    } catch (err) {
      s.setRoomRepoError(appErrorCopy(err, 'Could not link repo.'));
    } finally {
      s.setRoomRepoBusy(false);
    }
  };

  return {
    loadRoomRepoPicker,
    applyRoomRepository,
    loadRoomRepoChoice: async () => {
      const s = ref.current;
      if (!s.transport || !s.activeCommunityId) return;
      s.setRoomRepoError(null);
      try {
        await loadRoomRepoPicker(true);
      } catch {
        s.setRoomRepoError('Could not load repos. Try again.');
      }
    },
    handleAskOwnerGrant: async (fullName: string) => {
      const s = ref.current;
      if (!s.transport) return;
      s.setOwnerGrant(null);
      const access = await s.transport.githubRepositoryAccess(fullName).catch(() => undefined);
      s.uncoveredOwnersRef.current.add(fullName.split('/')[0]?.toLowerCase() ?? '');
      if (access?.installUrl) {
        s.setOwnerGrant({ repository: fullName, installUrl: access.installUrl });
        void Share.share({
          message: ownerGrantShareMessage({ repository: fullName, installUrl: access.installUrl }),
        });
        return;
      }
      s.setRoomRepoNotice(
        access?.accessible
          ? `${fullName} is already available below.`
          : `Could not confirm GitHub coverage for ${fullName}. Try again once the owner has installed the app.`,
      );
    },
    handleCreateGitHubRepository: async (installationId: number, name: string) => {
      const s = ref.current;
      if (!s.transport) return;
      s.setRoomRepoError(null);
      try {
        const candidate = await s.transport.githubRepositoryCreate({
          installationId,
          name,
          private: true,
        });
        if (s.githubScope) {
          await updateGitHubAccess(s.githubScope, (current) => ({
            ...current,
            candidates: [...current.candidates, candidate],
          }));
        }
        await applyRoomRepository(candidate);
      } catch (err) {
        s.setRoomRepoError(appErrorCopy(err, 'Could not create repo.'));
        throw err;
      }
    },
    handleUnlinkRoomRepository: async () => {
      const s = ref.current;
      if (!s.transport || !s.roomRepository || s.roomRepoBusy) return;
      const confirmed = await Modal.confirm(
        `Unlink ${s.roomRepository.binding.name}?`,
        s.openCornerCount > 0
          ? `This ${ROOM_LABEL} becomes chat-only. Open ${CORNER_LABEL}s keep their copies of the repo; messages and history are untouched.`
          : `This ${ROOM_LABEL} becomes chat-only. Messages and history are untouched.`,
        { cancelText: 'Cancel', confirmText: 'Unlink repo', destructive: true },
      );
      if (!confirmed) return;
      s.setRoomRepoBusy(true);
      s.setRoomRepoError(null);
      try {
        await s.transport.roomRepositoryRemove(s.decodedId);
        s.clearRoomRepository();
        s.setShowRoomRepoPicker(false);
      } catch {
        s.setRoomRepoError('Could not unlink the repository.');
      } finally {
        s.setRoomRepoBusy(false);
      }
    },
    handleReconnectRoomRepository: async () => {
      const s = ref.current;
      if (!s.roomRepoAccessIssue || !s.transport || !s.githubScope) return;
      s.setRoomRepoError(null);
      s.setRoomRepoNotice('Refreshing repositories…');
      let candidates: RepoCandidate[];
      let installations: GitHubInstallationAccess[];
      try {
        const access = await readGitHubAccess(s.transport, s.githubScope, true);
        candidates = access.candidates;
        installations = access.installations;
        s.setRoomRepoNotice(null);
      } catch {
        s.setRoomRepoNotice(null);
        s.setRoomRepoError('Could not refresh repositories. Return to Beeline and try again.');
        return;
      }
      const plan = githubRepositoryLinkagePlan(s.roomRepoAccessIssue.fullName, candidates, installations);
      if (plan.kind === 'available') {
        s.setRoomRepoAccessIssue(null);
        s.setCornerOpenRepoPrompt(false);
        return;
      }
      const confirmed = await Modal.confirm(
        'Choose repositories on GitHub',
        GITHUB_REPOSITORY_SELECTION_INSTRUCTION,
        { cancelText: 'Cancel', confirmText: 'Continue to GitHub' },
      );
      if (!confirmed) return;
      if (plan.kind === 'manage') void s.handleManageGitHubInstallation(plan.installation);
      else void s.handleAddGitHubAccount();
    },
    handleConfirmTargetBranch: async (message: ChatDisplayMessage) => {
      const s = ref.current;
      const proposal = message.targetBranchProposal;
      if (!s.transport || !proposal || s.targetBranchActionId) return;
      if (s.viewerIsAgent || !s.canManageWorkspace) {
        s.setTargetBranchNotice({
          proposalId: proposal.proposalId,
          text: 'Only a workspace manager can change the target branch.',
        });
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
        return;
      }
      s.setTargetBranchActionId(proposal.proposalId);
      s.setTargetBranchNotice(null);
      try {
        const result = await s.transport.roomTargetBranchSet(s.decodedId, proposal.to);
        s.applyRoomRepositoryResult(result);
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      } catch (err) {
        s.setTargetBranchNotice({ proposalId: proposal.proposalId, text: appErrorCopy(err) });
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
      } finally {
        s.setTargetBranchActionId(null);
      }
    },
  };
}
