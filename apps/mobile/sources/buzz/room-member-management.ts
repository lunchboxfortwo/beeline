import { ROOM_VIEW_MEMBER_LIMIT, type RoomView } from '@beeline/api-contract/phone';

/** The identity watch for a live top-level chat covers its entire visible roster. */
export function completeChatMemberIds(view: RoomView): ReadonlySet<string> | null {
  const visibleIds = new Set(view.members.map((member) => member.identity.pubkey));
  if (view.members.length < ROOM_VIEW_MEMBER_LIMIT) return visibleIds;
  if (view.parent || view.room.archived) return null;
  const identityWatch = view.watchFilters.find((filter) => filter.kinds?.length === 1 && filter.kinds[0] === 0);
  const watchedIds = new Set(identityWatch?.authors);
  for (const id of visibleIds) if (!watchedIds.has(id)) return null;
  return watchedIds;
}

export function roomMemberManagementState({
  isDirectMessage,
  participantsHydrated,
  pickerRequested,
}: {
  isDirectMessage: boolean;
  participantsHydrated: boolean;
  pickerRequested: boolean;
}) {
  return {
    canOpenRoster: !isDirectMessage && participantsHydrated,
    pickerVisible: !isDirectMessage && pickerRequested,
  };
}
