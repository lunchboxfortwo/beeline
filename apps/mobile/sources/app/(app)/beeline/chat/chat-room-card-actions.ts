import type React from 'react';
import * as Haptics from 'expo-haptics';
import { router, type Href } from 'expo-router';
import { Modal } from '@/modal';
import type { RoomView } from '@beeline/api-contract/phone';
import { monolithPhoneOperation, phoneOperationFailureReason } from '@/sync/transport/monolith-operation';
import { connectorOfferCeremonyRoute } from '@/buzz/connector-offer-ceremony';
import type { ChatDisplayMessage } from '@/buzz/room-view-presentation';
import type { MonolithRigTransport } from '@/sync/transport';
import type { PollDraft } from '@/components/buzz/CreatePollSheet';

type Setter<T> = React.Dispatch<React.SetStateAction<T>>;

export type ChatRoomCardContext = {
  decodedId: string;
  activeCommunityId: string | null;
  cacheViewerPubkey: string;
  viewerIsAgent: boolean;
  roomSurface: RoomView | null;
  transport: MonolithRigTransport | null;
  grantActionId: string | null;
  choiceActionId: string | null;
  connectorOfferActionId: string | null;
  createPollBusy: boolean;
  readRoom: () => void;
  setPermissionActionId: Setter<string | null>;
  setGrantActionId: Setter<string | null>;
  setChoiceActionId: Setter<string | null>;
  setConnectorOfferActionId: Setter<string | null>;
  setCreatePollBusy: Setter<boolean>;
  setCreatePollVisible: Setter<boolean>;
};

/**
 * Interactive card decision actions (write-permission, grants, choices, polls,
 * connector offers) owned 1:1 by `useChatRoomOwner`.
 */
export function createChatRoomCardActions(ref: { current: ChatRoomCardContext }) {
  const openConnectorOfferCeremony = (
    offerId: string,
    connectorType: string,
    pairedConnectorId: string,
    roomId: string,
    directSignIn = false,
  ) => {
    const s = ref.current;
    router.push(
      connectorOfferCeremonyRoute({
        workspaceId: s.activeCommunityId ?? '',
        viewerId: s.cacheViewerPubkey,
        roomId,
        offerId,
        connectorType,
        pairedConnectorId,
        directSignIn,
      }) as Href,
    );
  };

  return {
    handleWritePermission: async (message: ChatDisplayMessage, decision: 'allow' | 'deny') => {
      const s = ref.current;
      const p = message.writePermission;
      if (
        !s.transport || !p || !p.repository || p.status !== 'pending' || s.viewerIsAgent ||
        (p.purpose === 'squire-spending' && p.ownerPubkey !== s.cacheViewerPubkey)
      ) {
        return;
      }
      s.setPermissionActionId(p.permissionId);
      try {
        await s.transport.respondToWritePermission(
          s.decodedId, p.permissionId, p.requestId, p.agentPubkey, decision, p.repository,
        );
        void Haptics.notificationAsync(
          decision === 'allow' ? Haptics.NotificationFeedbackType.Success : Haptics.NotificationFeedbackType.Warning,
        );
      } catch (err) {
        console.warn('Write permission response failed:', err);
      } finally {
        s.setPermissionActionId(null);
      }
    },
    handleGrantDecision: async (grantId: string, decision: 'always' | 'once' | 'deny') => {
      const s = ref.current;
      if (s.viewerIsAgent || s.grantActionId) return;
      s.setGrantActionId(grantId);
      try {
        await monolithPhoneOperation('decideAgentGrant', { grantId, decision });
        void Haptics.notificationAsync(
          decision === 'deny' ? Haptics.NotificationFeedbackType.Warning : Haptics.NotificationFeedbackType.Success,
        );
      } catch (err) {
        Modal.alert('Could not answer', phoneOperationFailureReason(err));
      } finally {
        s.setGrantActionId(null);
      }
    },
    handleChoiceAnswer: async (choiceId: string, optionId: string): Promise<boolean> => {
      const s = ref.current;
      if (s.viewerIsAgent || s.choiceActionId) return false;
      s.setChoiceActionId(choiceId);
      try {
        await monolithPhoneOperation('answerChoice', { choiceId, optionId });
        const picked = s.roomSurface?.messages.find((m) => m.choice?.choiceId === choiceId)?.choice;
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
        return picked?.options.find((o) => o.optionId === optionId)?.label === 'Something else';
      } catch (err) {
        s.readRoom();
        console.warn('Choice answer failed:', err);
        Modal.alert('Could not answer', phoneOperationFailureReason(err));
        return false;
      } finally {
        s.setChoiceActionId(null);
      }
    },
    handleCreatePoll: async (draft: PollDraft): Promise<boolean> => {
      const s = ref.current;
      if (s.createPollBusy) return false;
      s.setCreatePollBusy(true);
      try {
        await monolithPhoneOperation('createRoomPoll', { roomId: s.decodedId, ...draft });
        s.setCreatePollVisible(false);
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
        return true;
      } catch (err) {
        Modal.alert('Could not create poll', phoneOperationFailureReason(err));
        return false;
      } finally {
        s.setCreatePollBusy(false);
      }
    },
    continueConnectorOffer: async (
      offerId: string,
      connectorType: string,
      pairedConnectorId: string,
      reconnect: boolean,
    ) => {
      try {
        if (reconnect) await monolithPhoneOperation('acceptConnectorOffer', { offerId });
        openConnectorOfferCeremony(offerId, connectorType, pairedConnectorId, ref.current.decodedId, reconnect);
      } catch (err) {
        Modal.alert('Could not open sign-in', phoneOperationFailureReason(err));
      }
    },
    handleAcceptConnectorOffer: async (offerId: string, connectorType: string) => {
      const s = ref.current;
      if (s.viewerIsAgent || s.connectorOfferActionId) return;
      s.setConnectorOfferActionId(offerId);
      try {
        const accepted = await monolithPhoneOperation('acceptConnectorOffer', { offerId });
        if (accepted.status !== 'accepted') {
          openConnectorOfferCeremony(offerId, connectorType, accepted.connectorId, accepted.roomId);
        }
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      } catch (err) {
        Modal.alert('Could not connect', phoneOperationFailureReason(err));
      } finally {
        s.setConnectorOfferActionId(null);
      }
    },
    openWorkbench: () => {
      const s = ref.current;
      router.push({
        pathname: '/beeline/settings/workbench',
        params: {
          ...(s.activeCommunityId ? { workspaceId: s.activeCommunityId } : {}),
          ...(s.cacheViewerPubkey ? { viewerId: s.cacheViewerPubkey } : {}),
        },
      } as Href);
    },
  };
}
