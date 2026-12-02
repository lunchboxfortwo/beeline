import { displayRoomMessage } from '@/buzz/room-view-presentation';
import { readRoomViewMessage, type PhoneOperationMap } from '@beeline/api-contract/phone';
import { buildTurnActivity } from './activity-timeline';
import type { ToolIdentityLookup } from './tool-identity-lookup';
import { toolLedgerLines, type ToolLedgerLine } from './tool-ledger';

export function toolPageLines(
  page: PhoneOperationMap['readRoomTools']['output'],
  lookup?: ToolIdentityLookup,
): ToolLedgerLine[] {
  if (!Array.isArray(page.messages) || page.messages.length > 50)
    throw new Error('Tool output did not match the expected format.');
  const messages = page.messages.map(readRoomViewMessage);
  if (messages.some((message) => !message))
    throw new Error('Tool output did not match the expected format.');
  return toolLedgerLines(
    buildTurnActivity(
      messages.flatMap((message) => displayRoomMessage(message!, '').activity ?? []),
      { settled: true, lookup },
    ).steps,
    false,
    lookup,
  );
}
