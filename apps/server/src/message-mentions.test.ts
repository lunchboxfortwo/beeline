import { describe, expect, it } from 'vitest';
import { normalizeAgentIdMentions, hasChannelMention, hasSystemReportMention, isChannelMentionToken, stripMentionHandles, typedMentionHandles } from './message-mentions.js';

describe('typedMentionHandles', () => {
  it('does not turn forwarded quote text into a fresh mention', () => {
    expect(typedMentionHandles('> @bee already answered\n\nFORWARDED FROM #general')).toEqual(
      new Set(),
    );
    expect(typedMentionHandles('> old line\n@bee take a look')).toEqual(new Set(['bee']));
  });

  it('does not read the author credited in a forward caption as a mention', () => {
    expect(typedMentionHandles('> ship it\n\nFORWARDED FROM #general · @bee')).toEqual(new Set());
    expect(typedMentionHandles('@ada see this\n\nFORWARDED FROM #general · @bee')).toEqual(
      new Set(['ada']),
    );
  });

  it('skips handles inside inline code spans and fenced code blocks', () => {
    expect(typedMentionHandles('The probe reads `@goosy and @hoots take it`.')).toEqual(new Set());
    expect(typedMentionHandles('Probe:\n```ts\nsend("@goosy fix it");\n```\nDone.')).toEqual(
      new Set(),
    );
    expect(typedMentionHandles('```\n@goosy never closed\n@hoots')).toEqual(new Set());
  });

  it('reads a handle in prose next to code', () => {
    expect(typedMentionHandles('@candy see `@goosy` in the probe')).toEqual(new Set(['candy']));
    expect(typedMentionHandles('```\n@goosy\n```\n@candy fix R1')).toEqual(new Set(['candy']));
    expect(typedMentionHandles('Run `npm test`, then @candy merge')).toEqual(new Set(['candy']));
  });

  it('keeps reading mentions after an unclosed backtick', () => {
    expect(typedMentionHandles('a stray ` backtick, @candy take it')).toEqual(new Set(['candy']));
    expect(typedMentionHandles('stray `\n@candy take it')).toEqual(new Set(['candy']));
  });

  it('reads a literal @channel token through the same tokenizer path as a handle', () => {
    expect(typedMentionHandles('@channel please review')).toEqual(new Set(['channel']));
  });
});

describe('isChannelMentionToken', () => {
  it('matches the reserved token case-insensitively', () => {
    expect(isChannelMentionToken('channel')).toBe(true);
    expect(isChannelMentionToken('Channel')).toBe(true);
    expect(isChannelMentionToken('CHANNEL')).toBe(true);
    expect(isChannelMentionToken(' channel ')).toBe(true);
  });

  it('does not match an ordinary handle', () => {
    expect(isChannelMentionToken('ada')).toBe(false);
    expect(isChannelMentionToken('channels')).toBe(false);
    expect(isChannelMentionToken('the-channel')).toBe(false);
  });
});

describe('hasChannelMention', () => {
  it('is true only when a live @channel token is written', () => {
    expect(hasChannelMention('@channel heads up')).toBe(true);
    expect(hasChannelMention('@Channel heads up')).toBe(true);
    expect(hasChannelMention('please check the #channel')).toBe(false);
    expect(hasChannelMention('@ada please review')).toBe(false);
  });

  it('ignores @channel written inside a quoted/forwarded line, like any other mention', () => {
    expect(hasChannelMention('> @channel already answered\n\nFORWARDED FROM #general')).toBe(
      false,
    );
  });
});


it('ignores paired double quotes on one line but preserves unmatched quotes and other markdown', () => {
  for (const text of ['"@ada"', '“@ada”', '"@ada" and “@ada”'])
    expect(typedMentionHandles(text), text).toEqual(new Set());
  for (const text of ['"@ada', '“@ada', '"@ada”', '"start\n@ada"', "'@ada'", '**@ada**'])
    expect(typedMentionHandles(text), text).toEqual(new Set(['ada']));
  expect(typedMentionHandles('"@ada" @bee “@ada”')).toEqual(new Set(['bee']));
  expect(hasChannelMention('"@channel"')).toBe(false);
  expect(hasSystemReportMention('“@system”')).toBe(false);
  expect(hasSystemReportMention('“quoted” @system')).toBe(true);
});

it('drops the active tag and keeps the same handle inside straight or curly quotes', () => {
  expect(stripMentionHandles('@captain Here is the exact quote: "@captain approved it".', ['captain']))
    .toBe('Here is the exact quote: "@captain approved it".');
  expect(stripMentionHandles('@captain Here is the exact quote: “@captain approved it”.', ['captain']))
    .toBe('Here is the exact quote: “@captain approved it”.');
});

it('normalizes only live ID tokens, preserving existing handles and punctuation', () => {
  const key = 'abcdef012345';
  const member = { id: key.padEnd(64,'0'), name: 'Ruby', handle: 'ruby' };
  const examples = ['`@' + key + '`', '"@' + key + '"', '> @' + key, '```\n@' + key + '\n```',
    'FORWARDED FROM #chat · @' + key].join('\n\n');
  expect(normalizeAgentIdMentions(`Bonjour @${key}, cc @${member.id}.\n\n${examples}`, [member]))
    .toBe(`Bonjour @ruby, cc @ruby.\n\n${examples}`);
  const other = { id: key.padEnd(64,'1'), name: 'Peer', handle: 'peer' };
  expect(normalizeAgentIdMentions(`Hi @${key}, cc @${other.id}`,[member, other])).toBe('Hi, cc @peer');
  expect(normalizeAgentIdMentions(`cc @${key} and @deadbeef1234`,[member, { ...other, handle: key.toUpperCase() }]))
    .toBe(`cc @${key} and @deadbeef1234`);
  for (const handle of [null, 'channel', 'SYSTEM', 'Review', 'play-review', 'scheduler', 'Peer']) {
    expect(normalizeAgentIdMentions(`Hi @${member.id}.`,[{ ...member, handle }, other])).toBe('Hi Ruby.');
  }
  expect(normalizeAgentIdMentions(`Hi @${key} there`,[{ ...member, name: '', handle: null }])).toBe('Hi there');
});
