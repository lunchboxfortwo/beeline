import type { RoomView } from '@beeline/api-contract/phone';
import type { MonolithRigTransport } from '@/sync/transport';
import { liveChatList } from './chat-list-store';

export async function reopenIfDismissed(
  transport: MonolithRigTransport,
  view: RoomView,
  relayUrl: string,
  viewerPubkey: string,
): Promise<void> {
  const workspaceId = view.room.workspaceId;
  if (workspaceId) {
    const list = liveChatList({ relayUrl, viewerPubkey, workspaceId });
    const row = list?.chats.find((item) => item.room.id === view.room.id);
    if (row && !row.closed) return;
  }
  await transport.reopenChat(view.room.id);
}
