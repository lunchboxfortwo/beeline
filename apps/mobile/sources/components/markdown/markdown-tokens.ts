import { Lexer, Tokenizer, type Token, type Tokens } from 'marked';

/** A list item's checkbox, carried to the renderer as an html token. */
export const TASK_DONE = '\u0000task:done';
export const TASK_OPEN = '\u0000task:open';

/**
 * Chat text is not a document: `text\n---` is a line and a rule, not a
 * heading, and an indented line is prose, not code.
 */
class ChatTokenizer extends Tokenizer {
  override lheading(): undefined {
    return undefined;
  }
  override code(): undefined {
    return undefined;
  }
}

function textToken(text: string): Tokens.Text {
  return { type: 'text', raw: text, text, escaped: false };
}

/** Each line of a top-level paragraph is its own block, spaced like the rest. */
function splitLines(paragraph: Tokens.Paragraph): Tokens.Paragraph[] {
  const lines: Token[][] = [[]];
  for (const token of paragraph.tokens) {
    if (token.type !== 'text' || !token.raw.includes('\n')) {
      lines[lines.length - 1]!.push(token);
      continue;
    }
    token.raw.split('\n').forEach((part, index) => {
      if (index > 0) lines.push([]);
      if (part) lines[lines.length - 1]!.push(textToken(part));
    });
  }
  return lines
    .filter((tokens) => tokens.length > 0)
    .map((tokens) => {
      const raw = tokens.map((token) => token.raw).join('');
      return { type: 'paragraph', raw, text: raw, tokens };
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

function normalize(tokens: Token[], topLevel: boolean): Token[] {
  return tokens.flatMap((token): Token[] => {
    if (token.type === 'code' && openingOnly(token as Tokens.Code)) {
      const text = token.raw.trim().split('\n')[0]!.trim();
      return [{ type: 'paragraph', raw: text, text, tokens: [textToken(text)] }];
    }
    if (token.type === 'blockquote') {
      (token as Tokens.Blockquote).tokens = normalize((token as Tokens.Blockquote).tokens, false);
    }
    markTasks(token);
    if (topLevel && token.type === 'paragraph') return splitLines(token as Tokens.Paragraph);
    return [token];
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

/** The chat dialect of GitHub Markdown, as the transcript renderer reads it. */
export function markdownTokens(markdown: string): Token[] {
  const tokenizer = new ChatTokenizer();
  const tokens = normalize(new Lexer({ gfm: true, tokenizer }).lex(markdown), true);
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
