import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { buildBwrapArgv } from './bwrap-sandbox.js';

it('mounts the short TMPDIR as a real directory and reaches a bridge started afterward', () => {
  const bwrapPath = 'bwrap';
  const native = /^\s+--tmp-overlay\s/m.test(spawnSync(bwrapPath, ['--help'], { encoding: 'utf8' }).stdout ?? '');
  // Give the fixture its own /var/tmp so it can create the short link even
  // when Vitest itself is running in a read-only Beeline sandbox.
  const result = spawnSync(bwrapPath, [
    '--bind', '/', '/', '--dev-bind', '/dev', '/dev',
    '--tmpfs', '/var/tmp', '--tmpfs', '/mnt',
    '--setenv', 'XDG_STATE_HOME', '/mnt/' + 'long-state-directory/'.repeat(6), '--',
    process.execPath, '--import', 'tsx', '--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      import { spawn } from 'node:child_process';
      import { once } from 'node:events';
      import { existsSync, lstatSync, mkdirSync, readFileSync, symlinkSync } from 'node:fs';
      import { createServer } from 'node:net';
      import { dirname } from 'node:path';
      import { createInterface } from 'node:readline';
      import { wrapAgentCommand } from ${JSON.stringify(new URL('./bwrap-sandbox.ts', import.meta.url).href)};
      import { preparePrivateSocketDirectory } from ${JSON.stringify(new URL('./local-socket.ts', import.meta.url).href)};
      import { bridgeSocketPath } from ${JSON.stringify(new URL('./session-join/bridge-socket.ts', import.meta.url).href)};
      import { stateDir } from ${JSON.stringify(new URL('./session-join/store.ts', import.meta.url).href)};

      const scratch = '/mnt/agent-home/tmp';
      const tmpDir = '/var/tmp/beeline-0123456789ab';
      mkdirSync(scratch, { recursive: true });
      symlinkSync('../../mnt/agent-home/tmp', tmpDir);
      const bridgeSocket = bridgeSocketPath(stateDir());
      assert(bridgeSocket.startsWith('/var/tmp/'));
      assert.equal(existsSync(dirname(bridgeSocket)), false);
      const command = wrapAgentCommand({
        bwrapPath: ${JSON.stringify(bwrapPath)},
        spec: { mode: 'readonly', cwd: process.cwd(), tmpDir },
        command: process.execPath,
        args: ['-e', \`
          const assert = require('node:assert/strict');
          const fs = require('node:fs');
          const tmp = process.env.TMPDIR;
          assert.equal(tmp, '/var/tmp/beeline-0123456789ab');
          assert.equal(fs.lstatSync(tmp).isDirectory(), true, 'TMPDIR must be a directory');
          assert.equal(fs.realpathSync(tmp), tmp);
          fs.writeFileSync(tmp + '/proof', 'scratch');
          process.stdin.once('data', () => {
            const peer = require('node:net').createConnection(process.argv[1]);
            peer.setEncoding('utf8');
            let reply = '';
            peer.on('data', chunk => { reply += chunk; });
            peer.on('end', () => assert.equal(reply, 'bridge ready'));
          });
          console.log('sandbox ready');
        \`, bridgeSocket],
      });
      assert.equal(command.args.includes('--tmp-overlay'), ${native});
      assert.equal(command.args.includes('beeline-mountpoints'), ${!native});
      const sandbox = spawn(command.command, command.args, {
        env: { ...process.env, TMPDIR: tmpDir },
        stdio: ['pipe', 'pipe', 'inherit'],
      });
      const ended = once(sandbox, 'close');
      const lines = createInterface({ input: sandbox.stdout });
      const bridge = createServer(peer => peer.end('bridge ready'));
      try {
        await Promise.race([
          once(lines, 'line').then(([line]) => assert.equal(line, 'sandbox ready')),
          ended.then(([code]) => assert.fail('sandbox exited before ready: ' + code)),
        ]);
        await preparePrivateSocketDirectory(bridgeSocket);
        bridge.listen(bridgeSocket);
        await once(bridge, 'listening');
        sandbox.stdin.end('connect');
        assert.equal((await ended)[0], 0);
      } finally {
        sandbox.kill();
        if (bridge.listening) await new Promise(done => bridge.close(done));
      }
      assert.equal(lstatSync(tmpDir).isSymbolicLink(), true);
      assert.equal(readFileSync(scratch + '/proof', 'utf8'), 'scratch');
    `,
  ], { encoding: 'utf8', timeout: 10000 });
  expect(result.status, result.stderr).toBe(0);
});

it('reads the same room scratch after restarting in a fresh mount namespace', () => {
  const storage = mkdtempSync(join(tmpdir(), 'beeline-nested-helper-'));
  try {
    const state = join(storage, 'state');
    expect(spawnSync('git', ['init', '-q', state]).status).toBe(0);
    for (const action of ['write', 'read']) {
      const run = spawnSync('bwrap', [
        '--ro-bind', '/', '/', '--tmpfs', '/tmp', '--tmpfs', '/var/tmp', '--tmpfs', '/mnt',
        '--bind', storage, '/mnt/home', '--bind', state, '/mnt/state',
        '--setenv', 'HOME', '/mnt/home', '--setenv', 'TMPDIR', '/tmp', '--',
        process.execPath, '--import', 'tsx', '--input-type=module', '-e', `
          import { readFile, writeFile } from 'node:fs/promises';
          import { prepareRoomTmpDir } from ${JSON.stringify(new URL('./local-socket.ts', import.meta.url).href)};
          const tmp = await prepareRoomTmpDir('/mnt/state/rooms/thread/agent-home', '/mnt/state');
          if (process.argv[1] === 'write') await writeFile(tmp + '/marker', 'first launch');
          else console.log(await readFile(tmp + '/marker', 'utf8'));
        `, action,
      ], { encoding: 'utf8' });
      expect(run.status, run.stderr).toBe(0);
      if (action === 'read') expect(run.stdout.trim()).toBe('first launch');
    }
  } finally {
    rmSync(storage, { recursive: true, force: true });
  }
});

it.each(['native', 'outer', 'fallback'] as const)('builds %s argv with existing credential masks', (mode) => {
  const root = mkdtempSync(join(tmpdir(), 'beeline-bwrap-argv-'));
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    const bwrapPath = join(root, 'bwrap');
    writeFileSync(bwrapPath, [
      '#!/bin/sh',
      `if [ "$1" = --help ]; then echo '${mode === 'native' ? '  --tmp-overlay DEST' : 'legacy bwrap'}'; exit 0; fi`,
      `exit ${mode === 'outer' ? 0 : 32}`,
    ].join('\n'), { mode: 0o700 });
    const scratch = { path: '/var/tmp/beeline-0123456789ab', source: '/mnt/scratch' };
    const missing = '/var/tmp/absent-mask';
    const file = '/var/tmp/existing-file';
    const directory = '/var/tmp/existing-dir';
    const command = buildBwrapArgv({
      bwrapPath,
      cwd: '/var/tmp',
      command: '/usr/bin/true',
      plan: {
        scratchAlias: scratch,
        readOnly: [],
        writable: [scratch.source],
        masks: [
          { path: missing, kind: 'dir', create: true },
          { path: file, kind: 'file' },
          { path: directory, kind: 'dir' },
        ],
      },
    });
    const argv = command.args.join('\n');
    expect(argv).toContain(`--ro-bind\n/dev/null\n${file}\n`);
    expect(argv).toContain(`--tmpfs\n${directory}\n`);
    expect(argv).toContain(`--bind-try\n${scratch.source}\n${scratch.source}\n`);
    expect(command.args.includes('--tmp-overlay')).toBe(mode === 'native');
    expect(command.args.includes('beeline-mountpoints')).toBe(mode === 'outer');
    if (mode === 'native') expect(command.args).not.toContain(bwrapPath);
    expect(command.args.includes(scratch.path)).toBe(mode !== 'fallback');
    expect(argv.includes(`--tmpfs\n${missing}\n`)).toBe(mode !== 'fallback');
    if (mode === 'fallback') {
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(
        `[body] sandbox skipped mountpoints ${JSON.stringify([missing, scratch.path])}`,
      );
    } else {
      expect(warn).not.toHaveBeenCalled();
    }
  } finally {
    warn.mockRestore();
    rmSync(root, { recursive: true, force: true });
  }
});
