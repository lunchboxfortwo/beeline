import { formatMessageTarget, parseAgentAddress, type ToolIdentityLookup } from './tool-identity-lookup';
import type { ToolSheetBody } from './tool-output-format';
import { extractMcpReceipt, unwrapMcpOutputObject } from './tool-call-classify';

export function extractSavedMessageReceipt(sources: readonly string[], lookup?: ToolIdentityLookup): string | undefined {
  for (const source of sources) {
    const receipt = extractMcpReceipt(source, lookup);
    if (receipt) return receipt;
  }
  return undefined;
}

export function savedMessageDelivery(sources: readonly string[]): 'Sent' | 'Queued' | undefined {
  for (const source of sources) {
    const result = unwrapMcpOutputObject(source);
    if (result?.delivered === true || result?.published === true) return 'Sent';
    if (result?.queued === true) return 'Queued';
    if (result?.stored === true) return 'Sent';
  }
  return undefined;
}

export function formatSentMessage(
  inputObj: Record<string, unknown> | undefined,
  title: string,
  lookup?: ToolIdentityLookup,
): { title: string; block: Extract<ToolSheetBody, { kind: 'sent-message' }> } | undefined {
  if (!(
    typeof inputObj?.text === 'string' &&
    inputObj.text.trim() &&
    (typeof inputObj.address === 'string' ||
      typeof inputObj.recipient === 'string' ||
      typeof inputObj.type === 'string' ||
      /^sent\b|^replied\b|^message\b/i.test(title))
  )) return undefined;

  const rawTarget =
    (typeof inputObj.address === 'string' ? inputObj.address : undefined) ??
    (typeof inputObj.recipient === 'string' ? inputObj.recipient : undefined);
  const room =
    (typeof inputObj.roomId === 'string' ? inputObj.roomId : undefined) ??
    (typeof inputObj.room === 'string' ? inputObj.room : undefined);
  const formatted = formatMessageTarget(rawTarget, room, lookup);
  const parsedAddr = parseAgentAddress(rawTarget, lookup);
  const receiverName = parsedAddr.agentDisplay ?? formatted.agent?.replace(/^@/, '');
  const fromTo =
    lookup?.speakerName && receiverName
      ? `${lookup.speakerName} to ${receiverName}`
      : receiverName
        ? `To ${formatted.agent ?? receiverName}`
        : undefined;
  const msgType = typeof inputObj.type === 'string' ? inputObj.type.toLowerCase() : '';
  const tag =
    msgType === 'reply'
      ? 'Reply'
      : msgType === 'blocked'
        ? 'Blocker'
        : undefined;
  const messageTitle = formatted.agent ? `Sent message to ${formatted.agent}` : 'Sent message';
  return {
    title: messageTitle,
    block: { kind: 'sent-message', fromTo, tag, text: inputObj.text.trim() },
  };
}
