import { ROOM_VIEW_MEMBER_LIMIT, type RoomView } from '@beeline/api-contract/phone';
import React, { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Card, Checkbox, ListItem, Separator, YStack } from 'tamagui';
import { Check } from 'lucide-react-native';
import { Btn, Copy, Glyph, HEIGHT, SheetFrame } from '@/ui/grammar';
import { appErrorCopy } from '@/buzz/app-error-copy';
import { completeChatMemberIds } from '@/buzz/room-member-management';
import { monolithPhoneOperation } from '@/sync/transport/monolith-operation';
import { Face } from '@/ui/screens/people/PeopleParts';
import { agentRow, personRow } from '@/ui/screens/people/people-rows';
import type { useWorkspaceRoster } from '@/ui/screens/people/use-workspace-roster';

const labels = {
    people: { title: 'Add people', plural: 'people', singular: 'person', sheetId: 'sheet-add-people-member' },
    agents: { title: 'Add agents', plural: 'agents', singular: 'agent', sheetId: 'sheet-add-agent-member' },
} as const;

/** Add workspace members to a chat in a single request. */
export function AddChatMembersSheet({ kind, close, room, roomTag, roster, viewerPubkey, onAdded }: {
    kind: 'people' | 'agents'; close: () => void; room: RoomView; roomTag: string;
    roster: ReturnType<typeof useWorkspaceRoster>; viewerPubkey?: string;
    onAdded: (roomView?: RoomView) => void;
}) {
    const { title, plural, singular, sheetId } = labels[kind];
    const workspaceName = roster.surface?.workspace.name ?? '';
    const { people, agents } = roster;
    const inChat = useMemo(() => completeChatMemberIds(room), [room]);
    const candidates = useMemo(() => {
        if (!inChat) return [];
        return kind === 'people'
            ? people.filter(({ identity }) => !inChat.has(identity.pubkey)).map((member) => personRow(member, viewerPubkey))
            : agents.filter(({ identity }) => !inChat.has(identity.pubkey)).map((member) => agentRow(member, viewerPubkey));
    }, [inChat, kind, people, agents, viewerPubkey]);
    const morePeople = inChat !== null && kind === 'people' && roster.morePeople;
    const roomId = room.room.id;
    const [picked, setPicked] = useState<readonly string[]>([]);
    const [adding, setAdding] = useState(false);
    const pending = useRef(false);
    const mounted = useRef(true);
    useLayoutEffect(() => {
        mounted.current = true;
        return () => { mounted.current = false; };
    }, []);
    const [error, setError] = useState<string | null>(null);
    const chosen = picked.filter((id) => candidates.some((row) => row.id === id));
    const atLimit = chosen.length === ROOM_VIEW_MEMBER_LIMIT;
    const confirmLabel = chosen.length ? `Add ${chosen.length} ${chosen.length === 1 ? singular : plural}` : `Choose ${plural} to add`;
    const toggle = (id: string) => setPicked((current) => current.includes(id) ? current.filter((x) => x !== id) : [...current, id]);
    const add = async () => {
        if (!chosen.length || pending.current) return;
        pending.current = true;
        setAdding(true);
        setError(null);
        try {
            const result = await monolithPhoneOperation('addRoomMember', { roomId, memberIds: chosen, includeRoomView: true });
            onAdded(result.roomView);
            if (!mounted.current) return;
            if (result.joined) {
                close();
            } else {
                setPicked([]);
                setError(`The selected ${plural} are already in ${roomTag}.`);
            }
        } catch (reason) {
            if (mounted.current) setError(appErrorCopy(reason, 'Could not add chat members.'));
        } finally {
            pending.current = false;
            if (mounted.current) setAdding(false);
        }
    };

    // Remove the modal and its scrim on this render, without waiting for the
    // sheet's dismissal animation or the server. Keep the selection for refusal.
    if (adding) return null;

    const footer = candidates.length ? (
        <YStack gap="2">
            {atLimit ? <Copy small quiet>{`Add up to ${ROOM_VIEW_MEMBER_LIMIT} ${plural} at a time.`}</Copy> : null}
            <Btn kind="primary" label={confirmLabel} disabled={!chosen.length} onPress={() => void add()} testID={`add-${kind}-confirm`}>
                {confirmLabel}
            </Btn>
        </YStack>
    ) : undefined;
    return (
        <SheetFrame open close={close} title={title} testID={sheetId} scrollable footer={footer}>
            <YStack gap="3">
                {inChat && (roster.surface || candidates.length || morePeople) ? (
                    <Copy small quiet>{`${kind === 'people' ? 'People' : 'Agents'} in ${workspaceName} that are not in ${roomTag} yet.`}</Copy>
                ) : null}
                {error ? <Copy small quiet role="alert">{error}</Copy> : null}
                {!inChat ? (
                    <Copy>The full chat member list is needed to add members.</Copy>
                ) : candidates.length ? (
                    <Card backgroundColor="raised" borderWidth={1} borderColor="stroke" paddingHorizontal="3">
                        {candidates.map((row, index) => {
                            const on = chosen.includes(row.id);
                            return (
                                <React.Fragment key={row.id}>
                                    <ListItem padding="0" paddingVertical="3" gap="3" minHeight={HEIGHT.sheetRow} backgroundColor="raised"
                                        role="checkbox" aria-checked={on} disabled={atLimit && !on} aria-label={`Choose ${row.handle}`} onPress={() => toggle(row.id)} testID={`pick-${row.id}`}>
                                        <Checkbox checked={on} width={24} height={24} borderRadius="sm" borderWidth={2} borderColor={on ? 'needsYou' : 'secondary'}
                                            backgroundColor="canvas" pointerEvents="none" aria-hidden>
                                            <Checkbox.Indicator><Glyph icon={Check} size={14} accent /></Checkbox.Indicator>
                                        </Checkbox>
                                        <Face row={row} />
                                        <YStack flex={1} minWidth={0}>
                                            <Copy>{row.handle}</Copy>
                                            {row.detail ? <Copy small quiet>{row.detail}</Copy> : null}
                                        </YStack>
                                    </ListItem>
                                    {index < candidates.length - 1 ? <Separator borderColor="stroke" /> : null}
                                </React.Fragment>
                            );
                        })}
                    </Card>
                ) : roster.surface && !morePeople ? (
                    kind === 'people' ? (
                        <Copy testID="people-all-in">{`Every ${workspaceName} person is already in ${roomTag}. To invite someone new to the workspace, use the People tab.`}</Copy>
                    ) : (
                        <Copy testID="agents-all-in">{`Every ${workspaceName} agent is already in ${roomTag}. To invite an outside agent or create one, use People.`}</Copy>
                    )
                ) : null}
                {morePeople ? (
                    <Btn kind="quiet" label="Show more people" disabled={roster.loadingMore}
                        onPress={() => void roster.loadMore('human')}>
                        Show more
                    </Btn>
                ) : null}
            </YStack>
        </SheetFrame>
    );
}
