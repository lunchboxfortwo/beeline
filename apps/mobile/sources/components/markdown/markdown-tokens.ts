import { Lexer, Tokenizer, type Token, type Tokens } from 'marked';
import {
  findChannelReferences,
  type ChannelReferenceIndex,
  type ChannelReferenceTarget,
} from '@/buzz/channel-reference';
import { findChatLinkTokens, type ChatLinkToken } from '@beeline/api-contract/phone';

/** A list item's checkbox, carried to the renderer as an html token. */
export const TASK_DONE = '\u0000task:done';
export const TASK_OPEN = '\u0000task:open';

const inlineCodeUrlPattern = /^https?:\/\/[^\s<>`]+$/i;

/** Inline code that is exactly one HTTP(S) URL opens like a link. */
export function inlineCodeUrl(text: string): string | null {
  if (!inlineCodeUrlPattern.test(text)) return null;
  try {
    const parsed = new URL(text);
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.hostname ? text : null;
  } catch {
    return null;
  }
}

/**
 * A bare web address, as the old reader found it: no backtick, never running
 * into a complete `[label](target)`, `**strong**` or `*emphasis*` written
 * against it, and trailing punctuation stays prose.
 */
const BARE_URL = /^https?:\/\/(?:(?!\[[^\]]+\]\([^)]+\)|\*\*[^\n]*?\*\*|(?<!\*)\*(?!\*)[^\n]*?\*(?!\*))[^\s<`])+/i;
/** A web address inside literal text, where Markdown no longer applies. */
const LITERAL_URL = /https?:\/\/[^\s<`]+/gi;

function supportsLookbehind(): boolean {
  try {
    return Boolean(new RegExp('(?<=1)(?<!1)'));
  } catch {
    return false;
  }
}

/**
 * Marked's `blockSkip` joins two regex literals that each use a named capture
 * group (`(?<a>`+)...\k<a>` and `(?<b>`+)...\k<b>`). When Metro compiles
 * `marked` for Hermes, `@babel/plugin-transform-named-capturing-groups-regex`
 * rewrites each literal independently to `\1`, so in the combined regex the
 * code-span branch's `\1` points at the link branch's group 1 instead of its
 * own group 3 and masks out closing `**`/`*` delimiters on native builds.
 * Building `blockSkip` from strings with explicit numbered backreferences
 * (`\1` for link, `\3` for code) prevents Babel from rewriting it.
 */
const BLOCK_SKIP = new RegExp(
  [
    '\\[(?:[^\\[\\]`]|(`+)[^`]+\\1(?!`))*?\\]\\((?:\\\\[\\s\\S]|[^\\\\\\(\\)]|\\((?:\\\\[\\s\\S]|[^\\\\\\(\\)])*\\))*\\)',
    `${supportsLookbehind() ? '(?<!`)()' : '(^|[^`])'}(\`+)[^\`]+\\3(?!\`)`,
    '<(?! )[^<>]*?>',
  ].join('|'),
  'g',
);

function bareUrl(text: string): string {
  return text.replace(/[),.;:!?]+$/, '');
}

function linkToken(url: string): Tokens.Link {
  return { type: 'link', raw: url, href: url, text: url, tokens: [textToken(url)] };
}

/** Splits code or literal text into plain runs and bare HTTP(S) web addresses. */
export function splitCodeUrls(text: string): { text: string; url?: string }[] {
  const parts: { text: string; url?: string }[] = [];
  let last = 0;
  for (const match of text.matchAll(LITERAL_URL)) {
    const url = bareUrl(match[0]);
    const at = match.index ?? 0;
    if (!url) continue;
    if (at > last) parts.push({ text: text.slice(last, at) });
    parts.push({ text: url, url });
    last = at + url.length;
  }
  if (last < text.length) parts.push({ text: text.slice(last) });
  return parts;
}

/** Literal text with its web addresses linked, as the old reader linked them. */
function literalTokens(text: string): Token[] {
  return splitCodeUrls(text).map((part) => (part.url ? linkToken(part.url) : textToken(part.text)));
}

function textToken(text: string): Tokens.Text {
  return { type: 'text', raw: text, text, escaped: false };
}

/**
 * The transcript's chat dialect. Messages written for the old reader keep
 * their text: each line is its own block, a quote or list ends at the first
 * line that is not one, backslashes and `~~` stay as typed, `_` is not
 * emphasis, reference definitions stay visible, and only http(s) addresses
 * link. `text\n---` is a line and a rule, and an indented line is prose.
 */
class ChatTokenizer extends Tokenizer {
  override lheading(): undefined {
    return undefined;
  }
  override code(): undefined {
    return undefined;
  }
  override def(): undefined {
    return undefined;
  }
  override escape(): undefined {
    return undefined;
  }
  override del(): undefined {
    return undefined;
  }
  override paragraph(src: string) {
    return super.paragraph(/^[^\n]*(?:\n|$)/.exec(src)![0]);
  }
  override blockquote(src: string) {
    const lines = /^(?: {0,3}>[^\n]*(?:\n|$))+/.exec(src);
    return lines ? super.blockquote(lines[0]) : undefined;
  }
  override list(src: string) {
    const lines = /^(?: *(?:[-*+]|\d+\.)[ \t]+[^\n]*(?:\n|$))+/.exec(src);
    return lines ? super.list(lines[0]) : undefined;
  }
  override emStrong(src: string, maskedSrc: string, prevChar?: string) {
    return src.startsWith('_') ? undefined : super.emStrong(src, maskedSrc, prevChar);
  }
  override autolink(src: string) {
    const link = super.autolink(src);
    return link && /^https?:\/\//i.test(link.href) ? link : undefined;
  }
  override url(src: string): Tokens.Link | undefined {
    const match = BARE_URL.exec(src);
    if (!match) return undefined;
    const url = bareUrl(match[0]);
    return url ? linkToken(url) : undefined;
  }
}

/**
 * Inline code reads as code, with its characters exactly as typed.
 * Italic-only spans (and callers outside the main transcript) keep non-URL
 * backticked words literal, linking embedded web addresses outside explicit
 * links. When `boldCodespans` is enabled for the main transcript, bold spans
 * (including bold+italic) keep inline code without raw backticks; embedded URLs
 * inside bold code spans are linked inside the code run by the renderer.
 */
function normalizeInline(
  tokens: Token[],
  inStrong: boolean,
  inEm: boolean,
  inLink: boolean,
  boldCodespans: boolean,
): Token[] {
  return tokens.flatMap((token): Token[] => {
    if (token.type === 'codespan') {
      const span = token as Tokens.Codespan;
      const keepLiteral = (inEm || inStrong) && !(inStrong && boldCodespans);
      if (keepLiteral && !inlineCodeUrl(span.text)) {
        // A link label has one destination: its own words never link again.
        return inLink ? [textToken(span.raw)] : literalTokens(span.raw);
      }
      // The parser decodes entities in code; keep a typed `&amp;` as typed.
      return [{ ...span, text: span.text.replace(/&/g, '&amp;') }];
    }
    if ('tokens' in token && token.tokens) {
      token.tokens = normalizeInline(
        token.tokens,
        inStrong || token.type === 'strong',
        inEm || token.type === 'em',
        inLink || token.type === 'link',
        boldCodespans,
      );
    }
    return [token];
  });
}

/** Move a task item's checkbox into a token the renderer receives. */
function markTasks(token: Token): void {
  if (token.type === 'list') {
    for (const item of (token as Tokens.List).items) {
      item.tokens = item.tokens.map((child) =>
        child.type === 'checkbox'
          ? { type: 'html', raw: child.checked ? TASK_DONE : TASK_OPEN, text: '', block: false, pre: false }
          : child,
      ) as Token[];
      item.tokens.forEach(markTasks);
    }
  } else if (token.type === 'blockquote') {
    (token as Tokens.Blockquote).tokens.forEach(markTasks);
  }
}

/** An unclosed fence with nothing typed under it is text, not a code frame. */
function openingOnly(token: Tokens.Code): boolean {
  const lines = token.raw.trimEnd().split('\n');
  const closed = lines.length > 1 && /^ {0,3}(`{3,}|~{3,})\s*$/.test(lines[lines.length - 1]!);
  return !closed && token.text.trim() === '';
}

function normalize(tokens: Token[], boldCodespans: boolean): Token[] {
  return tokens.map((token): Token => {
    if (token.type === 'code' && openingOnly(token as Tokens.Code)) {
      const text = token.raw.trim().split('\n')[0]!.trim();
      return { type: 'paragraph', raw: text, text, tokens: [textToken(text)] };
    }
    if (token.type === 'blockquote') {
      // A blank quoted line keeps its gap as an empty line of the quote.
      const quote = token as Tokens.Blockquote;
      quote.tokens = normalize(quote.tokens.map((child) =>
        child.type === 'space' ? { type: 'paragraph', raw: '', text: '', tokens: [] } : child), boldCodespans);
    }
    if (token.type === 'list') {
      for (const item of (token as Tokens.List).items) item.tokens = normalize(item.tokens, boldCodespans);
    }
    if (token.type === 'table') {
      const table = token as Tokens.Table;
      for (const cell of [...table.header, ...table.rows.flat()]) {
        cell.tokens = normalizeInline(cell.tokens, false, false, false, boldCodespans);
      }
    }
    markTasks(token);
    if ('tokens' in token && token.tokens && token.type !== 'blockquote' && token.type !== 'list') {
      token.tokens = normalizeInline(token.tokens, false, false, false, boldCodespans);
    }
    return token;
  });
}

/**
 * The parser joins every link target to a base URL, which turns `#beeline/…`
 * into `/#beeline/…`. The renderer reads the written target from the title.
 */
function keepLinkTargets(tokens: readonly Token[]): void {
  for (const token of tokens) {
    if (token.type === 'link') (token as Tokens.Link).title = (token as Tokens.Link).href;
    if ('tokens' in token && token.tokens) keepLinkTargets(token.tokens);
    if (token.type === 'list') for (const item of (token as Tokens.List).items) keepLinkTargets(item.tokens);
    if (token.type === 'table') {
      const table = token as Tokens.Table;
      for (const cell of [...table.header, ...table.rows.flat()]) keepLinkTargets(cell.tokens);
    }
  }
}

export type MarkdownTokenOptions = {
  /** Render inline code inside bold spans without raw backticks (main transcript). */
  boldCodespans?: boolean;
};

/** The chat dialect of GitHub Markdown, as the transcript renderer reads it. */
export function markdownTokens(markdown: string, options: MarkdownTokenOptions = {}): Token[] {
  const boldCodespans = options.boldCodespans === true;
  const tokenizer = new ChatTokenizer();
  const lexer = new Lexer({ gfm: true, tokenizer });
  if (boldCodespans) {
    tokenizer.rules = {
      ...tokenizer.rules,
      inline: { ...tokenizer.rules.inline, blockSkip: BLOCK_SKIP },
    };
  }
  const tokens = normalize(lexer.lex(markdown), boldCodespans);
  keepLinkTargets(tokens);
  return tokens;
}

export type MarkdownFence = { language: string | null; content: string };

/** A fence's language for the code frame; a mermaid diagram reads as plain code. */
export function fenceLanguage(lang: string | undefined): string | null {
  const language = lang?.trim() || null;
  return language === 'mermaid' ? null : language;
}

/** Every fenced block, in the order the renderer numbers them. */
export function tokenFences(tokens: readonly Token[]): Tokens.Code[] {
  const fences: Tokens.Code[] = [];
  const walk = (list: readonly Token[]) => {
    for (const token of list) {
      if (token.type === 'code') fences.push(token as Tokens.Code);
      else if (token.type === 'blockquote') walk((token as Tokens.Blockquote).tokens);
      else if (token.type === 'list') {
        for (const item of (token as Tokens.List).items) walk(item.tokens);
      }
    }
  };
  walk(tokens);
  return fences;
}

export function markdownFences(markdown: string): MarkdownFence[] {
  return tokenFences(markdownTokens(markdown)).map((fence) => ({
    language: fence.lang?.trim() || null,
    content: fence.text,
  }));
}

/** A run of plain prose, split by the tagged-token families below. */
type ProseSegment = {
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
const beelineLinkPattern = /(?<![A-Za-z0-9_/#])#beeline\/[^\s/()<>]+\/[0-9a-f]{64}(?![A-Za-z0-9_/-])/g;

/**
 * A tagged identity in prose: `@` and a handle token, the class the
 * composer's mention picker writes. The character before `@` must not be
 * handle text, so an email address never glosses its domain. Only handles
 * backed by this event's tags and current Room members gloss.
 */
const mentionPattern = /@([A-Za-z0-9][A-Za-z0-9_-]*)/g;

function findMentions(text: string, handles: ReadonlySet<string>) {
  const found: { start: number; end: number; tag: Omit<ProseSegment, 'text'> }[] = [];
  for (const match of text.matchAll(mentionPattern)) {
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
    [...value.matchAll(beelineLinkPattern)].map((match) => ({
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
