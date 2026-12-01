import { spawn } from 'node:child_process';
import { lstat, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { SHARED_CREDENTIALS } from './agent-command.js';
import { prepareRoomAgentCredentials } from './agent-home.js';
import { AgentSignIn, answerAgentSignInFrame } from './agent-sign-in.js';

const LINK = 'https://accounts.google.com/o/oauth2/auth?redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=fixture';
const START = { type: 'agent-sign-in', step: 'start', attemptId: 'attempt', cardId: 'card' } as const;
const token = SHARED_CREDENTIALS.find(({ kind }) => kind === 'antigravity')!;

const fakeAgy = `
  const { mkdirSync, writeFileSync } = require('node:fs');
  const { dirname, join } = require('node:path');
  const { HOME, LOGIN_PATH } = process.env;
  if (HOME !== process.cwd()) process.exit(2);
  console.error('Authentication required. Please visit the URL to log in:');
  console.error(${JSON.stringify(LINK)});
  console.error('Or, paste the authorization code here and press Enter:');
  let input = '';
  process.stdin.on('data', chunk => { input += chunk; });
  process.stdin.on('end', () => {
    if (input !== 'test-google-code\\n') {
      console.error('Error: authentication timed out.');
      console.error(input);
      process.exitCode = 1;
      return;
    }
    const path = join(HOME, LOGIN_PATH);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, 'fixture token');
  });
`;

it.each([true, false])('relays an Antigravity code and reports its result (accepted=%s)', async (accepted) => {
  const operatorHome = await mkdtemp(join(tmpdir(), 'beeline-agy-login-'));
  const roomHome = join(operatorHome, 'room');
  const execute = vi.fn();
  const log = vi.fn();
  const onResult = vi.fn();
  const onSignedIn = vi.fn();
  const launch = vi.fn<typeof spawn>((_file, _args, options) =>
    spawn(process.execPath, ['-e', fakeAgy], options));
  const signIn = new AgentSignIn({
    harness: 'antigravity',
    operatorHome,
    agentEnv: { HOME: roomHome, LOGIN_PATH: token.source },
    spawn: launch,
    onResult,
    onSignedIn,
  });
  try {
    const cards = new Map<string, string>();
    await answerAgentSignInFrame({ execute }, 'agent', signIn, START, cards, log);
    expect(launch).toHaveBeenCalledWith('agy', ['acp', '--login'], expect.objectContaining({
      cwd: operatorHome, env: expect.objectContaining({ HOME: operatorHome, LOGIN_PATH: token.source }),
    }));
    expect(execute).toHaveBeenLastCalledWith('reportAgentSignIn', {
      agentId: 'agent', attemptId: START.attemptId, kind: 'paste-code', authorizeUrl: LINK,
    });
    const code = accepted ? 'test-google-code' : 'rejected-google-code';
    await answerAgentSignInFrame({ execute }, 'agent', signIn, {
      type: 'agent-sign-in', step: 'code', attemptId: START.attemptId, code,
    }, cards, log);
    expect(execute).toHaveBeenLastCalledWith('reportAgentSignIn', {
      agentId: 'agent', attemptId: START.attemptId, cardId: START.cardId,
      ...(accepted ? { outcome: 'signed-in' } : { outcome: 'failed', error: 'Sign-in failed on the agent machine.' }),
    });
    expect(JSON.stringify({ reports: execute.mock.calls, logs: log.mock.calls })).not.toContain(code);
    expect(onResult).not.toHaveBeenCalled();
    expect(onSignedIn).toHaveBeenCalledTimes(accepted ? 1 : 0);
    if (accepted) {
      await expect(readFile(join(operatorHome, token.source), 'utf8')).resolves.toBe('fixture token');
      await prepareRoomAgentCredentials({
        root: roomHome, operatorHome, agentKind: 'antigravity', skillReleaseId: 'fixture',
      });
      const path = join(roomHome, token.dir, token.target);
      expect((await lstat(path)).isFile()).toBe(true);
      await expect(readFile(path, 'utf8')).resolves.toBe('fixture token');
    }
  } finally {
    signIn.stop();
    await rm(operatorHome, { recursive: true, force: true });
  }
});
