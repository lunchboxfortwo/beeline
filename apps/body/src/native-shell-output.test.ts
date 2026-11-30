import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { NATIVE_SHELL_OUTPUT_SCRIPT, WRITE_REFUSED_NOTE_ENV, writeRefusedNote } from './native-shell-output.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function stream(input: string, note?: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'native-shell-output-'));
  dirs.push(dir);
  const script = join(dir, 'hook.cjs');
  writeFileSync(script, NATIVE_SHELL_OUTPUT_SCRIPT);
  const env = { ...process.env };
  delete env[WRITE_REFUSED_NOTE_ENV];
  if (note) env[WRITE_REFUSED_NOTE_ENV] = note;
  const result = spawnSync(process.execPath, [script, 'stream', join(dir, 'output.txt')], {
    input,
    env,
    encoding: 'utf8',
  });
  expect(readFileSync(join(dir, 'output.txt'), 'utf8')).toBe(input);
  return result.stdout;
}

describe('native shell output in a thread session', () => {
  const note = writeRefusedNote('/srv/corners/c1', '/var/tmp/beeline-0123456789ab');

  it('names the checkout and scratch folder after a refused write', () => {
    const output = stream("cp: cannot create regular file 'x.jpg': Read-only file system\n", note);
    expect(output).toContain("Read-only file system");
    expect(output.trimEnd().split('\n').at(-1)).toBe(
      'That folder is read-only. You can write in /srv/corners/c1 and /var/tmp/beeline-0123456789ab.',
    );
  });

  it('finds the refusal past the visible head of long output', () => {
    const output = stream(`${'x'.repeat(5000)}\nOSError: [Errno 30] Read-only file system\n${'y'.repeat(5000)}`, note);
    expect(output).toContain('You can write in /srv/corners/c1 and /var/tmp/beeline-0123456789ab.');
  });

  // Root bypasses permission bits, so these cases only hold for an ordinary user.
  const asUser = process.getuid?.() === 0 ? it.skip : it;

  asUser('names the folders when a write is refused with Permission denied', () => {
    const dir = mkdtempSync(join(tmpdir(), 'native-shell-output-ro-'));
    dirs.push(dir);
    writeFileSync(join(dir, 'existing.jpg'), 'x', { mode: 0o444 });
    chmodSync(dir, 0o555);
    try {
      for (const line of [
        `touch: cannot touch '${join(dir, 'new.jpg')}': Permission denied`,
        `PermissionError: [Errno 13] Permission denied: '${join(dir, 'sub', 'new.jpg')}'`,
        `bash: ${join(dir, 'existing.jpg')}: Permission denied`,
      ]) {
        expect(stream(`${line}\n`, note), line).toContain(
          'That folder is read-only. You can write in /srv/corners/c1 and /var/tmp/beeline-0123456789ab.',
        );
      }
    } finally {
      chmodSync(dir, 0o755);
    }
  });

  asUser('leaves a refused read unchanged', () => {
    const dir = mkdtempSync(join(tmpdir(), 'native-shell-output-read-'));
    dirs.push(dir);
    const secret = join(dir, 'secret.txt');
    writeFileSync(secret, 'x');
    chmodSync(secret, 0o000);
    mkdirSync(join(dir, 'closed'), { mode: 0o755 });
    const hidden = join(dir, 'closed', 'photo.jpg');
    writeFileSync(hidden, 'x');
    chmodSync(join(dir, 'closed'), 0o000);
    for (const line of [
      `cat: ${secret}: Permission denied`,
      `PermissionError: [Errno 13] Permission denied: '${secret}'`,
      `ls: cannot open directory '${join(dir, 'closed')}': Permission denied`,
      `cp: cannot open '${secret}' for reading: Permission denied`,
      // Python's open(..., "rb") beneath a folder the session cannot traverse.
      `PermissionError: [Errno 13] Permission denied: '${hidden}'`,
      `PermissionError: [Errno 13] Permission denied: '${join(dir, 'closed', 'sub', 'photo.jpg')}'`,
    ])
      expect(stream(`${line}\n`, note), line).toBe(`${line}\n`);
    chmodSync(join(dir, 'closed'), 0o755);
  });

  it('adds nothing to output without a refused write, or outside a thread', () => {
    expect(stream('done\n', note)).toBe('done\n');
    expect(stream('touch: x: Read-only file system\n')).toBe('touch: x: Read-only file system\n');
  });
});
