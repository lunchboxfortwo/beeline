import React, { useMemo } from 'react';
import { roomTitle } from '@beeline/api-contract/phone';
import { agentRow } from '@/ui/screens/people/people-rows';
import { AddAgentSheet } from '@/ui/screens/people/AddAgentSheet';
import { useWorkspaceRoster } from '@/ui/screens/people/use-workspace-roster';
import { AddChatMembersSheet } from './AddChatMembersSheet';
import { useRoomView } from './use-room-view';

/**
 * People + or Agents + for one chat, opened from the chat itself (a slash
 * command or a starter prompt) rather than from its Members page. Mount it
 * only while open: it reads the chat and its workspace roster like Members.
 */
export function ChatAddSheet({ roomId, sheet, close }: { roomId: string; sheet: 'people' | 'agents'; close: () => void }) {
    const { room, viewerPubkey, refresh, accept } = useRoomView(roomId);
    const workspaceId = room?.room.workspaceId;
    const roster = useWorkspaceRoster(workspaceId);
    if (!room || !workspaceId) return null;
    return (
        <AddChatMembersSheet key={`${roomId}:${sheet}`} kind={sheet} close={close} room={room}
            roomTag={roomTitle(room.room.name) ?? ''} roster={roster} viewerPubkey={viewerPubkey}
            onAdded={(view) => { if (view) accept(view); else void refresh(); }} />
    );
}

/** Add an agent to a workspace (the People tab's Agents +), opened from a chat or the empty Chats list. */
export function WorkspaceAddAgentSheet({ workspaceId, close }: { workspaceId: string; close: () => void }) {
    const roster = useWorkspaceRoster(workspaceId);
    const agents = useMemo(() => roster.agents.map((agent) => agentRow(agent, roster.viewerPubkey)), [roster.agents, roster.viewerPubkey]);
    return (
        <AddAgentSheet open close={close} workspaceId={workspaceId} workspaceName={roster.surface?.workspace.name ?? ''} agents={agents} />
    );
}
