import { expect, it } from 'vitest';
import { sessionToolScopeMeta } from './harness-tool-scope.js';

it('turns off Claude-native wakes that bypass Beeline commands', () => {
  const meta = sessionToolScopeMeta('claude-agent-acp') as {
    claudeCode: { options: { env: Record<string, string> } };
  };
  expect(meta.claudeCode.options.env).toMatchObject({
    CLAUDE_CODE_SILENT_TURN_REMINDER: '0',
    CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1',
  });
});

it('declares no_reply_needed as a Claude terminal tool so a background wake can end without text', () => {
  const env = (meta: unknown) => (meta as { claudeCode: { options: { env: Record<string, string> } } }).claudeCode.options.env;
  expect(env(sessionToolScopeMeta('claude-agent-acp')).CLAUDE_CODE_TERMINAL_MCP_TOOLS)
    .toBe('mcp__beeline-agent__no_reply_needed');
  expect(env(sessionToolScopeMeta('/usr/bin/claude-code-acp', 'mcp__other__done, mcp__beeline-agent__no_reply_needed'))
    .CLAUDE_CODE_TERMINAL_MCP_TOOLS).toBe('mcp__other__done,mcp__beeline-agent__no_reply_needed');
  expect(JSON.stringify(sessionToolScopeMeta('codex-acp') ?? {})).not.toContain('no_reply_needed');
});
