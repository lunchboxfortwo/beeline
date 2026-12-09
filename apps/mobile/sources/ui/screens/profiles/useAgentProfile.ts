import { useState } from 'react';
import { monolithPhoneOperation } from '@/sync/transport/monolith-operation';
import { RoomViewClient } from '@/sync/transport/room-view-client';
import { USAGE_REFRESH_CLIENT_TIMEOUT_MS } from './usage-cell';
import { useMembersRouteState } from '@/app/(app)/beeline/useMembersRouteState';
import { useMembersReads } from '@/app/(app)/beeline/useMembersReads';
import { useMembersSoul } from '@/app/(app)/beeline/useMembersSoul';
import { useMembersConfiguration } from '@/app/(app)/beeline/useMembersConfiguration';
import { useMembersPresentation } from '@/app/(app)/beeline/useMembersPresentation';
import { agentSoulCopy, first } from '@/app/(app)/beeline/members';
import { useAgentProfileMessage } from '@/app/(app)/beeline/useMembersMembership';
import type { AgentVoiceApi } from './AgentVoice';

/**
 * The agent profile's data and actions: today's Members hooks composed the
 * way the old agent profile composed them (the one detail read, its live
 * refresh, soul edit, model/effort/fast, access, yolo and removal).
 */
export function useAgentProfile(agentId: string, workspaceId: string | undefined, close: () => void, roomId?: string) {
    const [
        identity, relayUrl, recordScope, resolvedWorkspaceId, focused, setIdentity, setRelayUrl,
        focusedRef, setWorkspaceError, agentRequestGenerationRef, retryGeneration,
        setSelectedAgent, setEditingAgentSoul, setOpenModelAxis, setModelAppliesNote, setYoloError,
        setAccessError, setLocalAgentId, setError, profileRetryGeneration, setWorking,
        selectedAgent, ownsSelectedAgent, editingAgentSoul,
        allowProfileNavigationRef, handleDraft, soulDraft, agentHandleDraft, agentSoulDraft, navigation,
        pendingConfigWriteRef, applyAgentReceipt, finishConfigWrite, modelAppliesTimerRef,
        setModelAxisError, waitingForEffortCatalogRef, canRemoveSelectedAgent, error, workspaceError,
        working, , setProfileRetryGeneration, setAgentHandleDraft, setAgentSoulDraft,
        params, openModelAxis, modelSearchQuery, setModelSearchQuery, modelAppliesNote, modelAxisError,
        selectedAgentOwnerByline, accessError, yoloError,
    ] = useMembersRouteState([workspaceId, agentId]);
    const [handleError, setHandleError] = useState<string | null>(null);
    const [writeClient, closeAgentSettings] = useMembersReads([
        identity, relayUrl, resolvedWorkspaceId, focused, agentId,
        setIdentity, setRelayUrl, focusedRef, setWorkspaceError,
        agentRequestGenerationRef, retryGeneration, setSelectedAgent, setEditingAgentSoul,
        setOpenModelAxis, setModelAppliesNote, setYoloError, setAccessError, setLocalAgentId, setError,
        profileRetryGeneration,
    ]);
    const messagePerson = useAgentProfileMessage(identity, resolvedWorkspaceId, setError);
    const [closeAgentProfile, messageSelectedAgent, , beginAgentSoulEdit, saveAgentSoul] = useMembersSoul([
        identity, resolvedWorkspaceId, selectedAgent, ownsSelectedAgent, editingAgentSoul,
        allowProfileNavigationRef, handleDraft, soulDraft, setEditingAgentSoul, agentHandleDraft,
        agentSoulDraft, close, messagePerson, agentId, navigation, setError, setWorking,
        pendingConfigWriteRef, writeClient, applyAgentReceipt, finishConfigWrite, setHandleError,
    ]);
    const [toggleModelAxis, setModelOption, setFastMode, toggleAnswersEveryone, toggleYolo, removeSelectedAgent] = useMembersConfiguration([
        modelAppliesTimerRef, setModelAppliesNote, selectedAgent, ownsSelectedAgent, () => modelAxes,
        setWorking, pendingConfigWriteRef, setError, writeClient, applyAgentReceipt, setOpenModelAxis,
        finishConfigWrite, setModelAxisError, waitingForEffortCatalogRef, setSelectedAgent,
        setYoloError, setAccessError, canRemoveSelectedAgent, resolvedWorkspaceId, recordScope,
        closeAgentSettings, agentId, close,
    ]);
    const [modelAxes, displayedError, busy] = useMembersPresentation([
        selectedAgent, error, workspaceError, working,
    ]);
    const voiceRoomId = roomId ?? first(params.roomId);
    const voiceApi: AgentVoiceApi | undefined = identity && relayUrl && resolvedWorkspaceId ? {
        contextKey: `${resolvedWorkspaceId}:${voiceRoomId ?? ''}:${identity.publicKey}`,
        read: () => new RoomViewClient({ baseUrl: relayUrl, identity }).agentVoices(resolvedWorkspaceId, agentId, voiceRoomId),
        save: (voiceId) => new RoomViewClient({ baseUrl: relayUrl, identity }).setAgentVoice(resolvedWorkspaceId, agentId, voiceId),
        preview: (voiceId) => new RoomViewClient({ baseUrl: relayUrl, identity }).previewAgentVoice(resolvedWorkspaceId, agentId, voiceId),
    } : undefined;

    return {
        detail: selectedAgent, workspaceId: resolvedWorkspaceId, viewerId: identity?.publicKey,
        loading: !selectedAgent && !displayedError, error: displayedError, busy, working,
        canEdit: ownsSelectedAgent, canRemove: Boolean(selectedAgent && canRemoveSelectedAgent),
        ownerByline: selectedAgentOwnerByline, soul: selectedAgent ? agentSoulCopy(selectedAgent) : '',
        editing: editingAgentSoul, handleDraft: agentHandleDraft, handleError, soulDraft: agentSoulDraft,
        setHandleDraft: setAgentHandleDraft, setSoulDraft: setAgentSoulDraft,
        beginEdit: beginAgentSoulEdit, cancelEdit: () => { setHandleError(null); setEditingAgentSoul(false); }, saveEdit: () => void saveAgentSoul(),
        close: () => void closeAgentProfile(), message: () => void messageSelectedAgent(),
        modelAxes, openModelAxis, closeModelAxis: () => setOpenModelAxis(null), modelSearchQuery, setModelSearchQuery,
        modelAppliesNote, modelAxisError, toggleModelAxis, setModelOption, setFastMode,
        toggleAnswersEveryone, toggleYolo, removeAgent: removeSelectedAgent, accessError, yoloError,
        refreshUsage: () => monolithPhoneOperation('refreshAgentUsage', { workspaceId: selectedAgent!.workspaceId, agentId }, { timeoutMs: USAGE_REFRESH_CLIENT_TIMEOUT_MS }),
        saveWake: async (url: string, key?: string) => {
            if (!selectedAgent) return;
            applyAgentReceipt(await monolithPhoneOperation('updateAgentWake', {
                workspaceId: selectedAgent.workspaceId, agentId: selectedAgent.agent.identity.pubkey, url, ...(key ? { key } : {}),
            }));
        },
        voiceApi,
        /** Revoke one approval from the profile's approvals list; a command rule stops matching at once. */
        /** One Revoke can end several rows (a machine approval in every workspace), so the profile then re-reads the server's list. */
        revokeGrant: async (grantId: string) => {
            try {
                await monolithPhoneOperation('revokeAgentGrant', { grantId });
                if (selectedAgent) setSelectedAgent({ ...selectedAgent, grants: selectedAgent.grants?.map((grant) =>
                    grant.grantId === grantId ? { ...grant, status: 'revoked' as const } : grant) });
            } finally {
                setProfileRetryGeneration((generation) => generation + 1);
            }
        },
    };
}
export type AgentProfile = ReturnType<typeof useAgentProfile>;
