import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

describe('repository_io numbered reads', () => {
  let callTool: typeof import('./read-only-mcp.js').callTool;
  const path = './numbered.txt';

  beforeAll(async () => {
    const root = mkdtempSync(join(realpathSync(homedir()), 'numbered-reads-'));
    const repository = join(root, 'repo');
    const skills = join(root, 'skills');
    const contents = Array.from({ length: 1002 }, (_, index) => `line ${index + 1}`).join('\r\n');
    for (const directory of [repository, skills]) {
      mkdirSync(directory);
      writeFileSync(join(directory, path), contents);
    }
    symlinkSync('numbered.txt', join(skills, 'link.txt'));
    vi.stubEnv('BEELINE_READONLY_ROOT', repository);
    vi.stubEnv('BEELINE_READONLY_AGENT_SKILLS_ROOT', skills);
    ({ callTool } = await import('./read-only-mcp.js'));
  });

  afterAll(() => vi.unstubAllEnvs());

  describe.each([
    { action: 'read', label: 'numbered.txt' },
    { action: 'skill', area: 'skills', label: 'skills/./numbered.txt' },
  ])('$action', ({ label, ...route }) => {
    const header = `${label} (1002 lines)\n`;

    it('returns an inclusive numbered CRLF range', async () => {
      await expect(callTool('repository_io', { ...route, path, start_line: 2, end_line: 4 }))
        .resolves.toBe(`${header}2: line 2\n3: line 3\n4: line 4`);
    });

    it('caps both windows and marks only an explicit oversize request', async () => {
      const window = Array.from({ length: 1000 }, (_, index) => `${index + 2}: line ${index + 2}`)
        .join('\n');
      const args = { ...route, path, start_line: 2 };
      await expect(callTool('repository_io', { ...args, end_line: 1002 }))
        .resolves.toBe(`${header}${window}\n[truncated at 1000 lines]`);
      await expect(callTool('repository_io', args)).resolves.toBe(`${header}${window}`);
    });

    it('rejects a start line past the end of the file', async () => {
      await expect(callTool('repository_io', { ...route, path, start_line: 1003 }))
        .rejects.toThrow(/^start_line must be an integer from 1 to 1002$/);
    });
  });

  it('refuses a symlink in the skills area', async () => {
    await expect(callTool('repository_io', { action: 'skill', area: 'skills', path: 'link.txt' }))
      .rejects.toThrow(/^approved agent reads do not follow symbolic links$/);
  });
});
