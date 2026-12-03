import { describe, expect, it } from 'vitest';
import { parseMarkdownSpans, pushTextWithAutoLinks } from './parseMarkdownSpans';
import type { MarkdownSpan } from './parseMarkdown';

describe('parseMarkdownSpans URL and inline code boundaries', () => {
  it('R1: parses URLs wrapped in inline code and bold/italic inline code without trailing backticks', () => {
    expect(parseMarkdownSpans('**`https://cuneiform.goodser.ai`**', false)).toEqual([
      {
        styles: ['bold', 'code'],
        text: 'https://cuneiform.goodser.ai',
        url: 'https://cuneiform.goodser.ai',
      },
    ]);

    expect(parseMarkdownSpans('Go poke at `https://cuneiform.goodser.ai`', false)).toEqual([
      { styles: [], text: 'Go poke at ', url: null },
      {
        styles: ['code'],
        text: 'https://cuneiform.goodser.ai',
        url: 'https://cuneiform.goodser.ai',
      },
    ]);

    expect(parseMarkdownSpans('*`https://cuneiform.goodser.ai`*', false)).toEqual([
      {
        styles: ['italic', 'code'],
        text: 'https://cuneiform.goodser.ai',
        url: 'https://cuneiform.goodser.ai',
      },
    ]);

    expect(parseMarkdownSpans('**`https://example.com/a**b`**', false)).toEqual([
      {
        styles: ['bold', 'code'],
        text: 'https://example.com/a**b',
        url: 'https://example.com/a**b',
      },
    ]);

    expect(parseMarkdownSpans('*`https://example.com/a*b`*', false)).toEqual([
      {
        styles: ['italic', 'code'],
        text: 'https://example.com/a*b',
        url: 'https://example.com/a*b',
      },
    ]);

    expect(parseMarkdownSpans('**`https://example.com/a**b`', false)).toEqual([
      { styles: [], text: '**', url: null },
      {
        styles: ['code'],
        text: 'https://example.com/a**b',
        url: 'https://example.com/a**b',
      },
    ]);
  });

  it('preserves RFC-3986 path, query, and hash inside backticked URLs and never absorbs stray backticks', () => {
    expect(parseMarkdownSpans('`https://a.com/x?y=1#z`', false)).toEqual([
      {
        styles: ['code'],
        text: 'https://a.com/x?y=1#z',
        url: 'https://a.com/x?y=1#z',
      },
    ]);

    expect(parseMarkdownSpans('**`https://a.com/x?y=1#z`**', false)).toEqual([
      {
        styles: ['bold', 'code'],
        text: 'https://a.com/x?y=1#z',
        url: 'https://a.com/x?y=1#z',
      },
    ]);

    expect(parseMarkdownSpans('https://cuneiform.goodser.ai`', false)).toEqual([
      {
        styles: [],
        text: 'https://cuneiform.goodser.ai',
        url: 'https://cuneiform.goodser.ai',
      },
      { styles: [], text: '`', url: null },
    ]);

    expect(parseMarkdownSpans('**https://cuneiform.goodser.ai`**', false)).toEqual([
      {
        styles: ['bold'],
        text: 'https://cuneiform.goodser.ai',
        url: 'https://cuneiform.goodser.ai',
      },
      { styles: ['bold'], text: '`', url: null },
    ]);

    const direct: MarkdownSpan[] = [];
    pushTextWithAutoLinks(direct, 'https://example.com`', []);
    expect(direct).toEqual([
      { styles: [], text: 'https://example.com', url: 'https://example.com' },
      { styles: [], text: '`', url: null },
    ]);
  });

  it('keeps non-URL inline code unlinked and preserves normal links and trailing punctuation stripping', () => {
    expect(parseMarkdownSpans('`const x = 1`', false)).toEqual([
      { styles: ['code'], text: 'const x = 1', url: null },
    ]);

    expect(parseMarkdownSpans('**`const x = 1`**', false)).toEqual([
      { styles: ['bold'], text: '`const x = 1`', url: null },
    ]);

    expect(parseMarkdownSpans('*`const x = 1`*', false)).toEqual([
      { styles: ['italic'], text: '`const x = 1`', url: null },
    ]);

    expect(parseMarkdownSpans('`curl https://example.com` and `https://`', false)).toEqual([
      { styles: ['code'], text: 'curl https://example.com', url: null },
      { styles: [], text: ' and ', url: null },
      { styles: ['code'], text: 'https://', url: null },
    ]);

    expect(parseMarkdownSpans('[label](https://a.com)', false)).toEqual([
      { styles: [], text: 'label', url: 'https://a.com' },
    ]);

    expect(parseMarkdownSpans('**See `https://cuneiform.goodser.ai` now**', false)).toEqual([
      { styles: ['bold'], text: 'See ', url: null },
      {
        styles: ['bold', 'code'],
        text: 'https://cuneiform.goodser.ai',
        url: 'https://cuneiform.goodser.ai',
      },
      { styles: ['bold'], text: ' now', url: null },
    ]);

    expect(parseMarkdownSpans('**`https://cuneiform.goodser.ai`**', true)).toEqual([
      {
        styles: ['code'],
        text: 'https://cuneiform.goodser.ai',
        url: 'https://cuneiform.goodser.ai',
      },
    ]);

    expect(parseMarkdownSpans('Visit (https://a.com), https://b.com.', false)).toEqual([
      { styles: [], text: 'Visit (', url: null },
      { styles: [], text: 'https://a.com', url: 'https://a.com' },
      { styles: [], text: '),', url: null },
      { styles: [], text: ' ', url: null },
      { styles: [], text: 'https://b.com', url: 'https://b.com' },
      { styles: [], text: '.', url: null },
    ]);
  });
});
