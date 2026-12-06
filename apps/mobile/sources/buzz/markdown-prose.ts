import {
  findChannelReferences,
  type ChannelReferenceIndex,
  type ChannelReferenceTarget,
} from '@/buzz/channel-reference';
import { findChatLinkTokens, type ChatLinkToken } from '@beeline/api-contract/phone';

/** A run of plain prose, split by the tagged-token families below. */
export type ProseSegment = {
  text: string;
  url?: string;
  mention?: boolean;
  channelRef?: ChannelReferenceTarget;
  /** A `↳thread` or `¶author-N` token; the server decides what it opens. */
  chatLink?: ChatLinkToken;
};

/** Splits every segment that is still plain prose; tagged segments pass through. */
function splitPlain(
  segments: ProseSegment[],
  find: (text: string) => { start: number; end: number; tag: Omit<ProseSegment, 'text'> }[],
): ProseSegment[] {
  const out: ProseSegment[] = [];
  for (const segment of segments) {
    if (segment.url || segment.mention || segment.channelRef || segment.chatLink) {
      out.push(segment);
      continue;
    }
    let last = 0;
    for (const match of find(segment.text)) {
      if (match.start > last) out.push({ text: segment.text.slice(last, match.start) });
      out.push({ text: segment.text.slice(match.start, match.end), ...match.tag });
      last = match.end;
    }
    if (last === 0) out.push(segment);
    else if (last < segment.text.length) out.push({ text: segment.text.slice(last) });
  }
  return out;
}

/** A Beeline object link written bare in prose. */
const BEELINE_LINK = /(?<![A-Za-z0-9_/#])#beeline\/[^\s/()<>]+\/[0-9a-f]{64}(?![A-Za-z0-9_/-])/g;

/**
 * A tagged identity in prose: `@` and a handle token, the class the
 * composer's mention picker writes. The character before `@` must not be
 * handle text, so an email address never glosses its domain. Only handles
 * backed by this event's tags and current Room members gloss.
 */
const MENTION_PATTERN = /@([A-Za-z0-9][A-Za-z0-9_-]*)/g;

function findMentions(text: string, handles: ReadonlySet<string>) {
  const found: { start: number; end: number; tag: Omit<ProseSegment, 'text'> }[] = [];
  for (const match of text.matchAll(MENTION_PATTERN)) {
    const at = match.index ?? 0;
    if (at > 0 && /[A-Za-z0-9_.-]/.test(text[at - 1]!)) continue;
    const handle = (match[1] ?? '').normalize('NFKC').toLocaleLowerCase();
    if (handles.has(handle)) found.push({ start: at, end: at + match[0].length, tag: { mention: true } });
  }
  return found;
}

/**
 * Plain prose split into tagged tokens: Beeline links, member mentions,
 * `#room` references that resolve exactly in this workspace, and chat links.
 * Code, links and table cells never reach here.
 */
export function glossProse(
  text: string,
  handles: ReadonlySet<string>,
  channelIndex?: ChannelReferenceIndex,
): ProseSegment[] {
  let segments = splitPlain([{ text }], (value) =>
    [...value.matchAll(BEELINE_LINK)].map((match) => ({
      start: match.index ?? 0,
      end: (match.index ?? 0) + match[0].length,
      tag: { url: match[0] },
    })),
  );
  if (handles.size) segments = splitPlain(segments, (value) => findMentions(value, handles));
  if (channelIndex) {
    segments = splitPlain(segments, (value) =>
      findChannelReferences(value, channelIndex).map((match) => ({
        start: match.start,
        end: match.end,
        tag: { channelRef: match.target },
      })),
    );
  }
  return splitPlain(segments, (value) =>
    findChatLinkTokens(value).map((token) => ({ start: token.start, end: token.end, tag: { chatLink: token } })),
  );
}

/** Join only standalone command tokens; paths, URLs and code stay literal. */
export function joinCommands(text: string): string {
  return text.replace(
    /(^|[\s(])\/([a-zA-Z][\w-]*)(?=$|[\s).,!?;:])/g,
    (_, before: string, name: string) => `${before}/\u2060${name.replace(/-/g, '\u2060-\u2060')}`,
  );
}
