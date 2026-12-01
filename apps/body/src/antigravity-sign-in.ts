import type { ChildProcess, spawn } from 'node:child_process';
import type { AgentSignInLink } from '@beeline/api-contract/daemon';
import { systemMessage } from '@beeline/api-contract/system-message-catalog';
import { answer, runOwned } from './wait.js';

const FAILED = systemMessage('agent-sign-in.sign-in-failed-on-the-agent-machine');
const EXPIRED =
  'This sign-in expired or was already used. Send the agent `/login` again to start a new one.';

type Result = { ok: true } | { ok: false; error: string };
type Attempt = {
  id: string;
  controller: AbortController;
  stdin: ChildProcess['stdin'];
  submitted: boolean;
  result: Promise<Result>;
};

/** Drive the native ACP login with private pipes. Never forward its output as an error. */
export class AntigravitySignIn {
  #attempt: Attempt | undefined;

  constructor(private readonly options: {
    command: () => string;
    operatorHome: string;
    env: Record<string, string>;
    spawn: typeof spawn;
    onResult: (attemptId: string, result: Result) => void;
  }) {}

  start(id: string): Promise<AgentSignInLink> {
    this.#attempt?.controller.abort();
    const controller = new AbortController();
    let output = '';
    let linked = false;
    return answer('Antigravity sign-in', [], (link) => {
      let stdin: ChildProcess['stdin'] = null;
      const result = runOwned({
        step: 'Antigravity sign-in',
        file: this.options.command(),
        args: ['acp', '--login'],
        // Room homes link to this native store. Login here also works when
        // the store has yet to be created or the CLI replaces it atomically.
        cwd: this.options.operatorHome,
        env: { ...this.options.env, HOME: this.options.operatorHome },
        stdin: 'pipe',
        captureOutput: false,
        signal: controller.signal,
        onSpawn: (child) => {
          stdin = child.stdin;
          child.stdin?.on('error', () => {});
          const read = (chunk: Buffer) => {
            if (linked) return;
            output = (output + chunk.toString()).slice(-16_000);
            if (!/paste the authorization code/i.test(output)) return;
            const authorizeUrl = /https:\/\/accounts\.google\.com\/o\/oauth2\/auth\?[^\s\x1b]+(?=\s)/.exec(output)?.[0];
            if (!authorizeUrl || new URL(authorizeUrl).searchParams.has('code')) return;
            linked = true;
            output = '';
            link.resolve({ kind: 'paste-code', authorizeUrl });
          };
          child.stdout?.on('data', read);
          child.stderr?.on('data', read);
        },
      }, { spawn: this.options.spawn }).then<Result, Result>(
        ({ code }) => code === 0 ? { ok: true } : { ok: false, error: FAILED },
        () => ({ ok: false, error: FAILED }),
      );
      const attempt: Attempt = { id, controller, stdin, submitted: false, result };
      this.#attempt = attempt;
      void attempt.result.then((result) => {
        if (!linked) link.reject(new Error(FAILED));
        if (this.#attempt === attempt) this.#attempt = undefined;
        if (linked && !attempt.submitted) this.options.onResult(id, result);
      });
    });
  }

  async submit(id: string, value: string): Promise<void> {
    const attempt = this.#attempt;
    const code = value.trim();
    if (attempt?.id !== id || attempt.submitted || !attempt.stdin?.writable)
      throw new Error(EXPIRED);
    if (!code || /[\r\n]/.test(code)) throw new Error(FAILED);
    attempt.submitted = true;
    attempt.stdin.end(`${code}\n`);
    const result = await attempt.result;
    if (!result.ok) throw new Error(result.error);
  }

  stop(): void {
    this.#attempt?.controller.abort();
  }
}
