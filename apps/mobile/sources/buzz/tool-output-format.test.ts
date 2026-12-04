import { describe, expect, it } from 'vitest';
import { buildToolSheetPresentation, parseReadableProse } from './tool-output-format';
import { computeIntralineDiff, parseUnifiedDiffFile, wrapMonospaceSpans } from './code-viewer-model';

describe('parseReadableProse', () => {
  it('formats web search summaries with separated links/citations cleanly', () => {
    const raw = [
      'Claude Code and OpenCode interleave prose and tool steps chronologically in one terminal stream, folding consecutive file reads into a single line and capping long outputs behind an expand toggle.',
      '',
      'Sources:',
      '- https://docs.anthropic.com/en/docs/claude-code',
      '- [OpenCode TUI](https://opencode.ai/docs/tui)',
    ].join('\n');

    const parsed = parseReadableProse(raw, { isWebSearch: true });
    expect(parsed).toEqual({
      paragraphs: [
        'Claude Code and OpenCode interleave prose and tool steps chronologically in one terminal stream, folding consecutive file reads into a single line and capping long outputs behind an expand toggle.',
      ],
      links: [
        {
          label: 'docs.anthropic.com/en/docs/claude-code',
          url: 'https://docs.anthropic.com/en/docs/claude-code',
        },
        {
          label: 'OpenCode TUI',
          url: 'https://opencode.ai/docs/tui',
        },
      ],
    });
  });

  it('keeps terminal logs, stack traces, and source code as mono instead of prose', () => {
    expect(
      parseReadableProse('PASS src/a.test.ts\n[… omitted …]\nKilled (signal SIGKILL)'),
    ).toBeUndefined();
    expect(
      parseReadableProse(
        '12:04:11 WARN api.usebeeline.app:443 retry 1\nC:\\Users\\dev\\beeline\\app.ts: loaded config',
      ),
    ).toBeUndefined();
    expect(
      parseReadableProse('const value = 1;\nexport function run() {\n  return value;\n}'),
    ).toBeUndefined();
    expect(parseReadableProse('tests passed')).toBeUndefined();
  });
});

describe('buildToolSheetPresentation (prose & web search)', () => {
  it('renders web search prose in Zone 1 with web search subtitle and Arguments & raw footer', () => {
    const sheet = buildToolSheetPresentation({
      title: 'Searched “Claude Code” OpenCode agent activity progress',
      searchScope: 'web',
      input: JSON.stringify({ query: '"Claude Code" OpenCode agent activity progress' }),
      detail: [
        'Claude Code and OpenCode interleave prose and tool steps chronologically in one terminal stream, folding consecutive file reads into a single line.',
        '',
        'https://docs.anthropic.com/en/docs/claude-code',
        'https://opencode.ai/docs/tui',
      ].join('\n'),
    });

    expect(sheet.subtitle).toBe('web search');
    expect(sheet.rawLabel).toBe('Arguments & raw');
    expect(sheet.zone1ShowsMonoVerbatim).toBeUndefined();
    expect(sheet.body).toEqual({
      kind: 'prose',
      paragraphs: [
        'Claude Code and OpenCode interleave prose and tool steps chronologically in one terminal stream, folding consecutive file reads into a single line.',
      ],
      links: [
        {
          label: 'docs.anthropic.com/en/docs/claude-code',
          url: 'https://docs.anthropic.com/en/docs/claude-code',
        },
        {
          label: 'opencode.ai/docs/tui',
          url: 'https://opencode.ai/docs/tui',
        },
      ],
    });
  });

  it('formats structured JSON web search summary + citations payloads as prose', () => {
    const sheet = buildToolSheetPresentation({
      title: 'Searched web',
      searchScope: 'web',
      detail: JSON.stringify({
        summary:
          'Modern coding agents summarize completed turns with concise outcome lines and fold consecutive read checks into one expandable row.',
        citations: [
          { title: 'Claude Code Docs', url: 'https://docs.anthropic.com/en/docs/claude-code' },
          'https://opencode.ai/docs/tui',
        ],
      }),
    });

    expect(sheet.body.kind).toBe('prose');
    if (sheet.body.kind === 'prose') {
      expect(sheet.body.paragraphs).toHaveLength(1);
      expect(sheet.body.links).toEqual([
        { label: 'Claude Code Docs', url: 'https://docs.anthropic.com/en/docs/claude-code' },
        { label: 'opencode.ai/docs/tui', url: 'https://opencode.ai/docs/tui' },
      ]);
    }
  });

  it('never promotes shell command output or failure output to prose', () => {
    const commandSheet = buildToolSheetPresentation({
      title: 'cat README.md',
      command: 'cat README.md',
      detail:
        'Beeline keeps chats quiet and surfaces real outcomes instead of raw step counts across phones and desktop clients.',
    });
    expect(commandSheet.body.kind).toBe('mono');

    const failedSheet = buildToolSheetPresentation({
      title: 'Searched web',
      searchScope: 'web',
      outcome: 'failure',
      detail:
        'The remote web search provider returned an upstream gateway timeout after retrying three times.',
    });
    expect(failedSheet.body.kind).toBe('mono');
  });
});

describe('buildToolSheetPresentation (code viewer & Option A diff)', () => {
  it('Reproduction code-viewer-prose-slab: parses numbered file reads into structured code with clean copyText and Two Inks language', () => {
    const numberedExcerpt = [
      '424:   const fetched = toolPageLines(page, lookup);',
      '425:   setLoaded((previous) => [...previous, ...fetched]);',
      '426:   setCursor(page.next);',
      '427:   if (!page.next) setRemoteIndex((index) => index + 1);',
      '428: })',
      '429: .catch(() => setFailed(true))',
      '430: .finally(() => {',
      '431:   pending.current = false;',
      '432:   setLoading(false);',
      '433: });',
    ].join('\n');

    expect(parseReadableProse(numberedExcerpt)).toBeUndefined();

    const sheet = buildToolSheetPresentation({
      title: 'Read ActivityTimeline.tsx:420-500',
      input: JSON.stringify({
        Path: 'apps/mobile/sources/components/buzz/ActivityTimeline.tsx',
        StartLine: 420,
        EndLine: 500,
      }),
      detail: numberedExcerpt,
      rawOutput: numberedExcerpt,
    });

    expect(sheet.title).toBe('ActivityTimeline.tsx');
    expect(sheet.subtitle).toBe('components/buzz · lines 420–500');
    expect(sheet.rawLabel).toBe('Arguments');
    expect(sheet.body.kind).toBe('code');
    if (sheet.body.kind === 'code') {
      expect(sheet.body.language).toBe('tsx');
      expect(sheet.body.extLabel).toBe('tsx');
      expect(sheet.body.lines).toHaveLength(10);
      expect(sheet.body.lines[0]).toEqual({
        line: 424,
        indent: 2,
        content: 'const fetched = toolPageLines(page, lookup);',
        raw: '  const fetched = toolPageLines(page, lookup);',
      });
      expect(sheet.body.lines[4]).toEqual({
        line: 428,
        indent: 0,
        content: '})',
        raw: '})',
      });
      // Clean copy omits all line-number prefixes.
      expect(sheet.rawText).toBe(sheet.body.copyText);
      expect(sheet.rawText).not.toMatch(/^\d+:/m);
      expect(sheet.rawText).toContain('  const fetched = toolPageLines(page, lookup);');
      expect(sheet.body.inscription).toMatch(/^tsx · 10 lines · /);
    }
  });

  it('normalizes common excess indentation on deeply nested excerpts while preserving original indentation in copyText', () => {
    const deep = [
      '10:         if (ready) {',
      '11:           return renderNode(child);',
      '12:         }',
    ].join('\n');
    const sheet = buildToolSheetPresentation({
      title: 'Read Panel.tsx:10-12',
      detail: deep,
    });
    expect(sheet.body.kind).toBe('code');
    if (sheet.body.kind === 'code') {
      expect(sheet.body.lines.map((l) => l.indent)).toEqual([0, 2, 0]);
      expect(sheet.body.copyText).toBe(
        '        if (ready) {\n          return renderNode(child);\n        }',
      );
    }
  });

  it('parses unified diffs with dual old/new line numbers, hunk context, and intraline token spans', () => {
    const diff = [
      '@@ -428,4 +428,4 @@ loadPage',
      '   })',
      '-  .catch(() => setFailed(true))',
      '+  .catch(() => recordPageFailure())',
      '   .finally(() => {',
      '     pending.current = false;',
      '@@ -435,5 +435,5 @@ summaryParts',
      ' const summaryParts = useMemo(() => {',
      '-    (line) => line.outcome === \'failure\',',
      '+    (line) => line.outcome === \'failure\' && !line.startupWarning,',
      '-  const failedCount = loadedFailed;',
      '+  const failedCount = hasRemote ? Math.max(run.failed, loadedFailed) : loadedFailed;',
    ].join('\n');

    const parsed = parseUnifiedDiffFile({
      path: 'apps/mobile/sources/components/buzz/ActivityTimeline.tsx',
      status: 'M',
      diff,
    });

    expect(parsed.filename).toBe('ActivityTimeline.tsx');
    expect(parsed.parentDir).toBe('components/buzz');
    expect(parsed.language).toBe('tsx');
    expect(parsed.addedCount).toBe(3);
    expect(parsed.removedCount).toBe(3);
    expect(parsed.hunkCount).toBe(2);

    const hunk0 = parsed.lines[0]!;
    expect(hunk0.kind).toBe('hunk');
    expect(hunk0.hunkRange).toBe('@@ −428,4 +428,4 @@');
    expect(hunk0.hunkContext).toBe('loadPage');

    const delCatch = parsed.lines.find((l) => l.kind === 'del' && l.oldLine === 429)!;
    const addCatch = parsed.lines.find((l) => l.kind === 'add' && l.newLine === 429)!;
    expect(delCatch.newLine).toBeUndefined();
    expect(addCatch.oldLine).toBeUndefined();
    expect(delCatch.intraline).toEqual([
      { text: '.catch(() => ', changed: false },
      { text: 'setFailed(true)', changed: true },
      { text: ')', changed: false },
    ]);
    expect(addCatch.intraline).toEqual([
      { text: '.catch(() => ', changed: false },
      { text: 'recordPageFailure()', changed: true },
      { text: ')', changed: false },
    ]);

    const intra = computeIntralineDiff(
      "const failedCount = loadedFailed;",
      "const failedCount = hasRemote ? Math.max(run.failed, loadedFailed) : loadedFailed;",
    );
    expect(intra.delSegments?.find((s) => s.changed)?.text).toBe('loadedFailed');
    expect(intra.addSegments?.find((s) => s.changed)?.text).toBe(
      'hasRemote ? Math.max(run.failed, loadedFailed) : loadedFailed',
    );
  });

  it('wraps long monospace code spans into continuation rows honoring a -2 ch continuation budget without losing token styles, whitespace, or grapheme boundaries', () => {
    const spans = [
      { text: 'const', meta: 'structure' },
      { text: ' fetched = ', meta: 'plain' },
      { text: 'toolPageLines', meta: 'name' },
      { text: '(page, lookup, { includeRemote: ', meta: 'plain' },
      { text: 'true', meta: 'value' },
      { text: ', preserveOrder: ', meta: 'plain' },
      { text: 'true', meta: 'value' },
      { text: ' });', meta: 'plain' },
    ];
    const rows = wrapMonospaceSpans(spans, 34, 2);
    expect(rows.length).toBeGreaterThanOrEqual(3);
    const rowTexts = rows.map((row) => row.map((s) => s.text).join(''));
    expect(rowTexts[0]!.length).toBeLessThanOrEqual(34);
    for (const cont of rowTexts.slice(1)) {
      expect(cont.length).toBeLessThanOrEqual(32);
    }
    expect(rowTexts.join('')).toBe(
      'const fetched = toolPageLines(page, lookup, { includeRemote: true, preserveOrder: true });',
    );
    expect(rows.flat().filter((s) => s.meta === 'value').map((s) => s.text)).toEqual(['true', 'true']);

    // Hard-wraps an unspaced token longer than a single row.
    const longUrl = wrapMonospaceSpans([{ text: 'a'.repeat(50), meta: 'value' }], 20, 2);
    expect(longUrl.map((r) => r.map((s) => s.text).join(''))).toEqual([
      'a'.repeat(20),
      'a'.repeat(18),
      'a'.repeat(12),
    ]);

    // Preserves surrogate pairs, multi-codepoint emoji clusters, and combining marks at wrap boundaries.
    const hasLoneSurrogate = (text: string) =>
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(text);

    const emojiRows = wrapMonospaceSpans([{ text: 'abcdefghijk😀suffix', meta: 'value' }], 12, 2);
    const emojiRowTexts = emojiRows.map((r) => r.map((s) => s.text).join(''));
    expect(emojiRowTexts.join('')).toBe('abcdefghijk😀suffix');
    expect(emojiRowTexts.every((r) => !hasLoneSurrogate(r))).toBe(true);
    expect(emojiRowTexts).toEqual(['abcdefghijk', '😀suffix']);

    const zwjInput = 'abcdefghijk👨‍👩‍👧‍👦end';
    const zwjRows = wrapMonospaceSpans([{ text: zwjInput, meta: 'value' }], 12, 2);
    const zwjTexts = zwjRows.map((r) => r.map((s) => s.text).join(''));
    expect(zwjTexts.join('')).toBe(zwjInput);
    expect(zwjTexts.every((r) => !hasLoneSurrogate(r))).toBe(true);
    expect(zwjTexts).toEqual(['abcdefghijk', '👨‍👩‍👧‍👦end']);

    const combiningInput = 'abcdefghijke\u0301suffix';
    const combiningRows = wrapMonospaceSpans([{ text: combiningInput, meta: 'value' }], 12, 2);
    const combiningTexts = combiningRows.map((r) => r.map((s) => s.text).join(''));
    expect(combiningTexts.join('')).toBe(combiningInput);
    expect(combiningTexts).toEqual(['abcdefghijke\u0301', 'suffix']);

    // Keeps graphemes intact even when a combining mark starts a new style span.
    const crossSpanRows = wrapMonospaceSpans(
      [
        { text: 'abcdefghijkl', meta: 0 },
        { text: '\u0301suffix', meta: 1 },
      ],
      12,
      2,
    );
    expect(crossSpanRows).toEqual([
      [
        { text: 'abcdefghijkl', meta: 0 },
        { text: '\u0301', meta: 1 },
      ],
      [{ text: 'suffix', meta: 1 }],
    ]);

    // Keeps regional indicator flag pairs intact when Intl.Segmenter is unavailable.
    const originalSegmenter = Intl.Segmenter;
    try {
      (Intl as unknown as { Segmenter?: typeof Intl.Segmenter }).Segmenter = undefined;
      const flagRows = wrapMonospaceSpans([{ text: 'abcdefghij🇨🇦suffix', meta: 'value' }], 12, 2);
      const flagTexts = flagRows.map((r) => r.map((s) => s.text).join(''));
      expect(flagTexts).toEqual(['abcdefghij🇨🇦', 'suffix']);

      const overflowFlagRows = wrapMonospaceSpans(
        [{ text: 'abcdefghijk🇨🇦🇺🇸end', meta: 'value' }],
        12,
        2,
      );
      const overflowFlagTexts = overflowFlagRows.map((r) => r.map((s) => s.text).join(''));
      expect(overflowFlagTexts).toEqual(['abcdefghijk', '🇨🇦🇺🇸end']);
    } finally {
      (Intl as unknown as { Segmenter?: typeof Intl.Segmenter }).Segmenter = originalSegmenter;
    }

    // Preserves whitespace runs at leading, boundary, and trailing positions.
    const wsInput = '  alpha   beta    gamma   ';
    const wsRows = wrapMonospaceSpans([{ text: wsInput, meta: 'plain' }], 12, 2);
    const wsTexts = wsRows.map((r) => r.map((s) => s.text).join(''));
    expect(wsTexts.join('')).toBe(wsInput);
    expect(wsRows.length).toBeGreaterThanOrEqual(2);
  });
});

describe('tool sheet audit', () => {
  it.each(['Read', 'Search', 'Fetch'])('does not report empty completion while %s is running', (title) => {
    const sheet = buildToolSheetPresentation({ title, input: '{"query":"example"}', outcome: 'running' });
    expect(sheet.statusLine).toBe('Running');
    expect(sheet.blocks).toEqual([]);
  });

  it.each([
    ['projection', { pattern: 'projection', path: 'apps/server/src' }, 'Found 1 file\napps/server/src/room-tool-projection.ts', 'mono'],
    ['Glob', { pattern: '**/*.ts', path: 'apps/server/src' }, 'No matches found', 'mono'],
    ['Grep', { pattern: 'projection', path: 'apps/server/src' }, 'apps/server/src/projection.ts:42: export const projection = [];', 'matches'],
  ])('shows %s output without creating numbered source lines', (title, input, detail, kind) => {
    const sheet = buildToolSheetPresentation({ title, input: JSON.stringify(input), detail });
    expect(sheet.title).toBe(title);
    expect(sheet.body.kind).toBe(kind);
    if (sheet.body.kind === 'matches') expect(sheet.body.groups[0]?.matches[0]?.line).toBe(42);
  });

  it.each([
    ['git diff', [
      'diff --git a/first.ts b/first.ts', 'index 111..222 100644', '--- a/first.ts', '+++ b/first.ts', '@@ -4 +4 @@', '-old', '+new',
      'diff --git a/second.ts b/second.ts', '--- a/second.ts', '+++ b/second.ts', '@@ -9 +9 @@', '-before', '+after',
    ]],
    ['apply_patch', [
      '*** Begin Patch', '*** Update File: first.ts', '@@ function example()', '-old', '+new',
      '*** Add File: second.ts', '+after', '*** End of File', '*** End Patch',
    ]],
  ])('shows each %s file separately and leaves patch markers out of code', (title, lines) => {
    const sheet = buildToolSheetPresentation({ title, detail: lines.join('\n') });
    expect(sheet.body.kind).toBe('diff');
    if (sheet.body.kind !== 'diff') return;
    expect(sheet.body.files.map((file) => file.filename)).toEqual(['first.ts', 'second.ts']);
    expect(sheet.body.files.flatMap((file) => file.lines.filter((line) => line.kind !== 'hunk').map((line) => line.code))).toEqual(
      title === 'git diff' ? ['old', 'new', 'before', 'after'] : ['old', 'new', 'after'],
    );
  });

  it.each(['plain unified patch', 'ordered Git patch', 'path-scoped ordered Git patch'])('retains file boundaries in a %s', (format) => {
    const ordered = format !== 'plain unified patch';
    const scoped = format === 'path-scoped ordered Git patch';
    const diff = [
      ...(ordered ? ['diff --git a/first.ts b/first.ts'] : []),
      '--- a/first.ts', '+++ b/first.ts', '@@ -4 +4 @@', '--- old content', '+++ new content',
      ...(!scoped ? [
        ...(ordered ? ['diff --git a/second.ts b/second.ts'] : []),
        '--- /dev/null', '+++ b/second.ts', '@@ -0,0 +1 @@', '+after',
      ] : []),
    ].join('\n');
    const sheet = buildToolSheetPresentation({
      title: scoped ? 'git diff' : 'Run command',
      ...(scoped ? { input: '{"path":"first.ts"}' } : {}),
      ...(ordered ? { blocks: [{ kind: 'text', text: 'Changes:' }, { kind: 'text', text: diff }] } : { detail: diff }),
    });
    expect(sheet.blocks.map((block) => block.kind)).toEqual(ordered ? ['caption', 'diff'] : ['diff']);
    const patch = sheet.blocks.find((block) => block.kind === 'diff');
    expect(patch?.files).toMatchObject([
      { filename: 'first.ts', lines: [{ kind: 'hunk' }, { code: '-- old content' }, { code: '++ new content' }] },
      ...(!scoped ? [{ filename: 'second.ts', status: 'added', lines: [{ kind: 'hunk' }, { code: 'after' }] }] : []),
    ]);
  });

  it('shows an ordered file read that includes a patch example as the file', () => {
    const text = [
      '# Guide', '', 'Example patch:', '```diff', '--- a/example.ts', '+++ b/example.ts',
      '@@ -1 +1 @@', '-old', '+new', '```',
    ].join('\n');
    const sheet = buildToolSheetPresentation({
      title: 'Read guide.md',
      input: '{"file_path":"guide.md"}',
      blocks: [{ kind: 'text', text }],
    });
    expect(sheet.body).toMatchObject({ kind: 'code', filename: 'guide.md', copyText: text });
  });

  it('starts a new unified patch file after an omitted part of a hunk', () => {
    const diff = [
      '--- a/first.ts', '+++ b/first.ts', '@@ -4,5 +4,5 @@', '-old', '+new', '[… omitted …]',
      '--- /dev/null', '+++ b/second.ts', '@@ -0,0 +1 @@', '+after',
    ].join('\n');
    const sheet = buildToolSheetPresentation({ title: 'Run command', detail: diff });
    expect(sheet.body).toMatchObject({
      kind: 'diff',
      truncated: true,
      files: [
        { filename: 'first.ts', lines: [{ kind: 'hunk' }, { code: 'old' }, { code: 'new' }, { hunkRange: '[… omitted …]' }] },
        { filename: 'second.ts', status: 'added', lines: [{ kind: 'hunk' }, { code: 'after' }] },
      ],
    });
  });

  it('keeps a literal omission marker and header-shaped changes inside a hunk', () => {
    const diff = [
      '--- a/first.ts', '+++ b/first.ts', '@@ -1,2 +1,2 @@', ' [… omitted …]',
      '--- old.ts', '+++ new.ts',
    ].join('\n');
    const sheet = buildToolSheetPresentation({ title: 'git diff', detail: diff });
    expect(sheet.body).toMatchObject({
      kind: 'diff',
      files: [{ filename: 'first.ts', lines: [
        { kind: 'hunk' },
        { kind: 'context', code: '[… omitted …]' },
        { kind: 'del', code: '-- old.ts' },
        { kind: 'add', code: '++ new.ts' },
      ] }],
    });
    expect(sheet.body).not.toHaveProperty('truncated');
  });

  it('keeps quoted search phrases together in empty result chips', () => {
    const sheet = buildToolSheetPresentation({
      title: 'Searched tools',
      input: JSON.stringify({ query: '"Claude Code" progress' }),
      detail: '{"tools":[]}',
    });
    expect(sheet.body).toMatchObject({ kind: 'empty', chips: ['"Claude Code"', 'progress'] });
  });

  it('uses only the reported send result and leaves off the thread task tag for ordinary messages', () => {
    const params = { title: 'message', input: JSON.stringify({ address: 'crayon@corner', type: 'normal', text: 'Check the snapshot.' }) };
    const running = buildToolSheetPresentation({ ...params, outcome: 'running' });
    expect(running.title).not.toContain('Sent');
    expect(running.subtitle).not.toMatch(/Queued|woke|Sent/);
    expect(running.body).toMatchObject({ kind: 'sent-message', text: 'Check the snapshot.' });
    expect(running.body).not.toMatchObject({ tag: 'Thread task' });
    const settled = buildToolSheetPresentation({ ...params, outcome: 'success', detail: '{"queued":true}' });
    expect(settled.subtitle).toContain('Queued');
    expect(settled.subtitle).not.toContain('woke');
  });

  it('uses the running outcome when app_tool is listing tools', () => {
    const sheet = buildToolSheetPresentation({
      title: 'app_tool tools',
      input: '{"app":"registry-mcp:squire","query":"browser"}',
      outcome: 'running',
    });
    expect(sheet.statusLine).toBe('Running');
    expect(sheet.subtitle).not.toContain('Succeeded');
  });
});
