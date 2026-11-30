// Proof stubs: data hooks read the fixture; navigation and network do nothing.
// updateRoom flips the fixture's visibility so the header line and row repaint.
// The screen, rows and sheet are the production components.
import React from 'react';
const f = () => (globalThis as any).__frame;
export const useRoomView = () => {
    const [, bump] = React.useState(0);
    f().repaint = () => bump(n => n + 1);
    return { room: f().room, viewerPubkey: 'a', relayUrl: 'https://relay.test', error: null, async refresh() { f().repaint(); }, accept() {} };
};
export const useWorkspaceRoster = () => ({ surface: { workspace: { name: 'Tubing Crew' } } });
export const useScheduledWork = () => ({ work: null });
export const scheduleTitle = () => ''; export const scheduleTrigger = () => '';
export const subscriptionTitle = () => ''; export const subscriptionWhen = () => '';
export const useRoomCorners = () => ({ record: { archived: { corners: [], total: 0 }, summary: { cornerCount: 0 } }, loadArchived: async () => undefined });
export const openPlace = () => {};
export const useIsDesktop = () => false;
export const useLatencyRouteFrame = () => undefined;
export const monolithPhoneOperation = async (name: string, input: any) => {
    f().calls.push([name, input]);
    if (name === 'updateRoom' && input.visibility) f().room = { ...f().room, room: { ...f().room.room, visibility: input.visibility } };
    return {};
};
export const refreshChatList = (key: unknown) => { f().calls.push(['refreshChatList', key]); };
export const router = { push() {}, replace() {}, navigate() {}, back() {} };
export const Modal = { alert() {}, confirm: async () => false };
export const leaveRoomWithConfirmation = async () => false;
export const cornerHref = () => '/';
export default {};
export class MonolithPhoneOperationError extends Error {}
