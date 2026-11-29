import React, { useMemo, useState } from 'react';
import { YStack } from 'tamagui';
import { roomTitle } from '@beeline/api-contract/phone';
import { Copy, Screen } from '@/ui/grammar';
import { openPlace } from '@/ui/shell/panel';
import { useIsDesktop } from '@/utils/responsive';
import { useLatencyRouteFrame } from '@/buzz/latency-route-hook';
import { workspaceRecord } from '@/buzz/workspace-records';
import { agentRow, personRow, type PeopleRow } from '@/ui/screens/people/people-rows';
import { MemberCard, SectionHead } from '@/ui/screens/people/PeopleParts';
import { useWorkspaceRoster } from '@/ui/screens/people/use-workspace-roster';
import { AddChatMembersSheet } from './AddChatMembersSheet';
import { useRoomView } from './use-room-view';
import { appErrorCopy } from '@/buzz/app-error-copy';
import { monolithPhoneOperation } from '@/sync/transport/monolith-operation';

/**
 * A chat's Members: exactly two sections, People and Agents, each with its own
 * + (build spec decision 5). Reached from the header's “N members” or from
 * Chat info; a phone route or the desktop right panel.
 */
export function MembersScreen({ roomId, close }: { roomId: string; close: () => void }) {
    useLatencyRouteFrame('/beeline/members');
    const desktop = useIsDesktop();
    const { room, viewerPubkey, error, refresh, accept } = useRoomView(roomId);
    const workspaceId = room?.room.workspaceId;
    const roster = useWorkspaceRoster(workspaceId);
    const [sheet, setSheet] = useState<'people' | 'agents' | null>(null);
    const tag = roomTitle(room?.room.name) ?? '';
    const scope = roster.scope;

    const people = useMemo(() => (room?.members ?? [])
        .filter((member) => member.identity.kind === 'human')
        .map((member) => personRow(member, viewerPubkey)), [room, viewerPubkey]);
    const agents = useMemo(() => (room?.members ?? [])
        .filter((member) => member.identity.kind === 'agent')
        .map((member) => {
            // Owner and usage live on the workspace roster row.
            const held = workspaceRecord(scope, member.identity.pubkey) as Parameters<typeof agentRow>[0] | null | undefined;
            const reviewer = room?.room.reviewerAgentId === member.identity.pubkey ? 'Reviewer' : undefined;
            return agentRow({ ...member, owner: held?.owner, usage: held?.usage, model: member.model ?? held?.model }, viewerPubkey, reviewer);
        }), [room, viewerPubkey, scope, roster.agents]);
    const openPerson = (row: PeopleRow) => row.id === viewerPubkey ? undefined
        : () => openPlace({ kind: 'person', memberId: row.id, workspaceId }, desktop);
    const openAgent = (row: PeopleRow) => () => openPlace({ kind: 'agent', agentId: row.id, workspaceId }, desktop);
    const canManageWorkspace = roster.surface?.viewer.permissions.manage === true;
    const canAddAgents = room?.viewer.permissions.manage === true;
    // Workspace admins and owners only, and only in a top-level chat: the server's own gate.
    const canRemove = canManageWorkspace && Boolean(room) && !room?.parent && !room?.directMessage;
    const [removing, setRemoving] = useState<string | null>(null);
    const [removeError, setRemoveError] = useState<string | null>(null);
    const removeMember = (row: PeopleRow) => !canRemove || row.id === viewerPubkey ? undefined : {
        label: `Remove ${row.handle} from ${tag}`,
        disabled: removing !== null,
        onPress: () => void (async () => {
            const { Modal } = await import('@/modal');
            const confirmed = await Modal.confirm(`Remove ${row.handle} from ${tag}?`, undefined, {
                cancelText: 'Cancel', confirmText: 'Remove', destructive: true,
            });
            if (!confirmed) return;
            setRemoving(row.id);
            setRemoveError(null);
            try {
                await monolithPhoneOperation('removeRoomMember', { roomId, memberId: row.id });
                await refresh();
            } catch (reason) {
                setRemoveError(appErrorCopy(reason));
            } finally {
                setRemoving(null);
            }
        })(),
    };

    return (
        <Screen title="Members" back={close} testID="members">
            {error || removeError ? <Copy small quiet role="alert">{error ?? removeError}</Copy> : null}
            <YStack gap="2" testID="members-people">
                <SectionHead title={`People · ${people.length}`} addLabel="Add people" testID="add-people"
                    onAdd={canManageWorkspace && workspaceId ? () => setSheet('people') : undefined} />
                <MemberCard rows={people} open={openPerson} remove={removeMember} />
            </YStack>
            <YStack gap="2" testID="members-agents">
                <SectionHead title={`Agents · ${agents.length}`} addLabel="Add agents" testID="add-agents"
                    onAdd={canAddAgents ? () => setSheet('agents') : undefined} />
                <MemberCard rows={agents} open={openAgent} remove={removeMember} />
            </YStack>
            {sheet && room && workspaceId ? (
                <AddChatMembersSheet key={`${roomId}:${sheet}`} kind={sheet} close={() => setSheet(null)} room={room}
                    roomTag={tag} roster={roster} viewerPubkey={viewerPubkey}
                    onAdded={(view) => { if (view) accept(view); else void refresh(); }} />
            ) : null}
        </Screen>
    );
}
