import { expect, it } from 'vitest';
import { agentPostText, repairAgentPost, repairSenderAddress } from './agent-post-text.js';

it.each(['think', 'thinking', 'THINK', 'THINKING'])(
  'R-REASONING-POST: removes leading %s while preserving the final reply', (tag) => {
    const reply = 'Final **reply**.\n\nKeep this paragraph.';
    expect(agentPostText(` <${tag}>Private\nreasoning.</${tag}>\n\n${reply} `)).toBe(reply);
    expect(agentPostText(`<${tag}>Private only.</${tag}>`)).toBe('');
    expect(agentPostText(`<${tag}>Unfinished reasoning`)).toBe('');
  },
);

it('R-REASONING-POST: an unclosed thinking block drops every private paragraph', () => {
  const privateOnly = repairAgentPost('<thinking>First private paragraph.\n\nSecond private paragraph.');
  expect(privateOnly.text).toBe('');
  expect(privateOnly.removed).toEqual(['unclosed <thinking> block']);
  expect(privateOnly.text).not.toContain('private paragraph');
  const repaired = repairAgentPost('Ship the rest.\n\n<thinking>First private paragraph.\n\nSecond private paragraph.');
  expect(repaired.text).toBe('Ship the rest.');
  expect(repaired.removed).toEqual(['unclosed <thinking> block']);
  expect(repaired.text).not.toContain('private paragraph');
  expect(repairAgentPost('<thinking>\nprivate notes\n\nShip the rest.').text).toBe('');
  expect(agentPostText('<thinking>Unfinished reasoning')).toBe('');
});

it('R-REASONING-POST: removes repeated blocks but preserves quoted examples and ordinary replies', () => {
  expect(agentPostText('<think>First</think>\n<thinking>Second</thinking>Final.')).toBe('Final.');
  for (const reply of ['Final **reply**.\n\nUnchanged.', 'Use <think>example</think> in XML.',
    '```xml\n<thinking>example</thinking>\n```', '<thinking-about>Visible XML</thinking-about>']) {
    expect(agentPostText(reply)).toBe(reply);
  }
});

it('repairs only the reply salutation and uses a greeting when the address is ambiguous', () => {
  const key = '34cf4160723a';
  const sender = { id: key.padEnd(64, 'a'), kind: 'human', handle: 'lunchboxfortwo' };
  const other = { id: 'b'.repeat(64), kind: 'agent', handle: 'abcdef012345' };
  const body = [' — prose ', key, ', "@', key, '", `@', key, '` and @abcdef012345'].join('');
  expect(repairSenderAddress('@' + key + body, sender.id, [sender, other])).toBe('@lunchboxfortwo' + body);
  expect(repairSenderAddress('@abcdef012345 hello', sender.id, [sender, other])).toBe('@abcdef012345 hello');
  for (const roster of [[], [sender, { ...other, handle: sender.handle }], [sender, { ...other, handle: key }]]) {
    expect(repairSenderAddress('@' + key + body, sender.id, roster)).toBe('Hello' + body);
  }
});
