import { describe, expect, it } from 'vitest';
import { ACTIVE_TOOL_COMMAND_MAX, readActiveToolStep } from './helper-overlay';

describe('readActiveToolStep', () => {
  const id = 'a'.repeat(64);
  it('keeps a bounded command and drops other extra fields', () => {
    expect(readActiveToolStep({ id, kind: 'command', command: 'npm test', stdout: 'planted' }))
      .toEqual({ id, kind: 'command', command: 'npm test' });
  });
  it.each([['', 'empty'], [' ', 'blank'], ['x'.repeat(ACTIVE_TOOL_COMMAND_MAX + 1), 'too long'], [7, 'not text']])(
    'rejects a %s command (%s)',
    (command) => expect(readActiveToolStep({ id, kind: 'command', command })).toBeUndefined(),
  );
});
