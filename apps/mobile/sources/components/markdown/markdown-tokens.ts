import { Lexer, Tokenizer, type Token, type Tokens } from 'marked';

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
const HAS_LITERAL_URL = /https?:\/\/[^\s<`]+/i;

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

/** Literal text with its web addresses linked, as the old reader linked them. */
function literalTokens(text: string): Token[] {
  const tokens: Token[] = [];
  let last = 0;
  for (const match of text.matchAll(LITERAL_URL)) {
    const url = bareUrl(match[0]);
    const at = match.index ?? 0;
    if (!url) continue;
    if (at > last) tokens.push(textToken(text.slice(last, at)));
    tokens.push(linkToken(url));
    last = at + url.length;
  }
  if (last < text.length) tokens.push(textToken(text.slice(last)));
  return tokens;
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
 * keep inline code without raw backticks while still preserving embedded URLs
 * as tappable links (and keeping explicit link labels on one destination).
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
      if (!inlineCodeUrl(span.text)) {
        if (inEm || (inStrong && !boldCodespans)) {
          // A link label has one destination: its own words never link again.
          return inLink ? [textToken(span.raw)] : literalTokens(span.raw);
        }
        if (inStrong && !inLink && HAS_LITERAL_URL.test(span.text)) {
          return literalTokens(span.text);
        }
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
  const tokenizer = new ChatTokenizer();
  const lexer = new Lexer({ gfm: true, tokenizer });
  tokenizer.rules = {
    ...tokenizer.rules,
    inline: { ...tokenizer.rules.inline, blockSkip: BLOCK_SKIP },
  };
  const tokens = normalize(lexer.lex(markdown), options.boldCodespans === true);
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
