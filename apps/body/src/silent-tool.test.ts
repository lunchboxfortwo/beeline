import * as sessionTools from './session-tool-connection.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { agentToolsFor } from './minimal-tool-surface.js';
import { callAgentTool } from './read-only-mcp-open-poll.js';
import { silenceAllowedFor } from './silent-wake.js';

describe('no_reply_needed', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('is mounted only when the session asks for it', () => {
    const names = (silent: boolean) => agentToolsFor(true, false, false, false, true, true, false, false, false, silent).map(tool => tool.name);
    expect(names(true)).toContain('no_reply_needed');
    expect(names(false)).not.toContain('no_reply_needed');
  });

  it.each(['human_tag', 'direct_message'])('keeps a %s turn owed, alone or batched with a background wake', reason => {
    expect(silenceAllowedFor([{ reason }])).toBe(false);
    expect(silenceAllowedFor([{ reason: 'schedule' }, { reason }])).toBe(false);
  });

  it('allows silence only when every command is a background wake', () => {
    expect(silenceAllowedFor([{ reason: 'corner_closed' }, { reason: 'subscribed_event' }])).toBe(true);
    expect(silenceAllowedFor([])).toBe(false);
    expect(silenceAllowedFor([{}])).toBe(false);
  });

  it('refuses while a person is owed a reply and acknowledges a background wake', async () => {
    vi.stubEnv('BEELINE_MCP_SURFACE', 'agent');
    vi.stubEnv('BEELINE_SILENT_TOOL', '1');
    const context = vi.spyOn(sessionTools, 'sessionCommandContext');
    context.mockResolvedValue({ roomId: 'room', requestId: 'human', silenceAllowed: false });
    await expect(callAgentTool('no_reply_needed', {}, 'call-1')).rejects.toThrow('A person is waiting for your reply');
    context.mockResolvedValue({ roomId: 'room', requestId: 'human' });
    await expect(callAgentTool('no_reply_needed', {}, 'call-2')).rejects.toThrow('A person is waiting for your reply');
    context.mockResolvedValue(undefined);
    await expect(callAgentTool('no_reply_needed', {}, 'call-3')).rejects.toThrow('A person is waiting for your reply');
    context.mockResolvedValue({ roomId: 'room', requestId: 'wake', silenceAllowed: true });
    expect(JSON.stringify(await callAgentTool('no_reply_needed', {}, 'call-4'))).toContain('acknowledged');
  });
});
