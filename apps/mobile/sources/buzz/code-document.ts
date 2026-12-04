import type { RoomViewMessage } from '@beeline/api-contract/phone';
import { agentMessageJsonMarkdown } from '@/buzz/agent-message-json';
import { markdownFences } from '@/components/markdown/markdown-tokens';
import { fenceInscription } from '@/buzz/code-fence';

export type CodeDocument = {
  type: 'code';
  title: string;
  inscription: string;
  code: string;
  language: string | null;
};

export function codeDocumentFromMessages(
  messages: readonly RoomViewMessage[],
  messageId: string,
  blockIndex: number,
): CodeDocument | null {
  if (!Number.isSafeInteger(blockIndex) || blockIndex < 0) return null;
  const message = messages.find((candidate) => candidate.id === messageId);
  if (!message) return null;
  const markdown =
    message.author.kind === 'agent'
      ? (agentMessageJsonMarkdown(message.text) ?? message.text)
      : message.text;
  const block = markdownFences(markdown)[blockIndex];
  if (!block) return null;
  const language = block.language;
  const title = language?.trim().toLowerCase() || 'text';
  return {
    type: 'code',
    title,
    inscription: fenceInscription(language, block.content),
    code: block.content,
    language,
  };
}
