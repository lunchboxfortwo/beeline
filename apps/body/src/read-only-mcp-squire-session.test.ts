import { afterEach, expect, it, vi } from 'vitest';
import { connectorOfferDepsFromEnv } from './read-only-mcp.js';
import { squireShareEndpoint } from './squire-browser-share.js';
import { executeAgentTool } from './read-only-mcp-open-poll.js';
import { sessionCommandContext, sessionToolRequest } from './session-tool-connection.js';

vi.mock('./session-tool-connection.js', () => ({
  sessionCommandContext: vi.fn(),
  sessionToolRequest: vi.fn(),
}));
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.mocked(sessionCommandContext).mockReset();
  vi.mocked(sessionToolRequest).mockReset();
});
const reply = (body: unknown) => ({ content: [{ type: 'text', text: JSON.stringify(body) }] });
function sessionEnv() {
  vi.stubEnv('BEELINE_SQUIRE_RELAY_URL', '');
  vi.stubEnv('BEELINE_SQUIRE_RELAY_TOKEN', '');
  vi.stubEnv('BEELINE_GRANT_RUNNER_FILE', '/fixture/endpoint');
  vi.stubEnv('BEELINE_DAEMON_ROOM_ID', 'room');
  vi.stubEnv('BEELINE_DAEMON_CORNER_ID', '');
  vi.stubEnv('BEELINE_DAEMON_TOKEN', '');
}

it('discovers Squire tools through the existing app_tool route without a Registry installation', async () => {
  sessionEnv();
  vi.mocked(sessionToolRequest).mockResolvedValue({ tools: [{ name: 'list_credentials' }] });
  expect(JSON.parse(await executeAgentTool('app_tool', { app: 'registry-mcp:squire' }, 'call')))
    .toEqual({ tools: [{ name: 'list_credentials' }] });
  expect(sessionToolRequest).toHaveBeenCalledWith('/session', {
    placeId: 'room', action: 'mcp', app: 'registry-mcp:squire', tool: undefined, args: undefined,
  });
});

it('sends the discovery query to the session so Squire discovery can be narrowed', async () => {
  sessionEnv();
  vi.mocked(sessionToolRequest).mockResolvedValue({ tools: [] });
  await executeAgentTool('app_tool', { app: 'registry-mcp:squire', query: 'operate_drive' }, 'call');
  expect(sessionToolRequest).toHaveBeenCalledWith('/session', expect.objectContaining({
    action: 'mcp', app: 'registry-mcp:squire', query: 'operate_drive',
  }));
});

it.each(['', 'corner'])('uses the live session for Squire status and calls (corner: %s)', async corner => {
  sessionEnv();
  vi.stubEnv('BEELINE_DAEMON_CORNER_ID', corner);
  const fetcher = vi.spyOn(globalThis, 'fetch');
  vi.mocked(sessionToolRequest).mockResolvedValue(reply({ credentials: [] }));
  const deps = connectorOfferDepsFromEnv();
  expect(await deps.squireReach!()).toEqual({ reachable: true });
  expect(await deps.squireCall!('list_credentials', { fields: 'summary' })).toEqual({ credentials: [] });
  expect(sessionToolRequest).toHaveBeenLastCalledWith('/session', {
    placeId: corner || 'room', action: 'mcp', app: 'registry-mcp:squire',
    tool: 'list_credentials', args: { fields: 'summary' },
  });
  expect(fetcher).not.toHaveBeenCalled();
  vi.mocked(sessionToolRequest).mockRejectedValue(new Error('Squire call is not authorized for this task'));
  expect(await deps.squireReach!()).toEqual({ reachable: false, cause: 'Squire status probe was not authorized' });
});

it('beeline-squire-browser-share-unknown-tool: posts a live card from a REPL-only Squire session', async () => {
  sessionEnv();
  const url = `https://share.trycloudflare.com/s/${'a'.repeat(43)}/`;
  const expiresAt = Date.now() + 60_000;
  const sessionId = 'browser-session';
  const title = 'Example';
  vi.mocked(sessionCommandContext).mockResolvedValue({ roomId: 'room', requestId: 'turn' });
  vi.mocked(sessionToolRequest).mockImplementation(async (_route, body) => {
    const input = body as { action?: string; tool?: string; args?: Record<string, unknown> };
    if (input.action === 'operation')
      return { id: 'share', messageId: 'card', url: 'https://server.usebeeline.app/s/share/' };
    if (input.tool !== 'repl')
      return { ...reply({ error: { code: 'unknown_tool' } }), isError: true };
    const value = input.args?.url ? undefined : { url, expiresAt: new Date(expiresAt).toISOString() };
    return reply({ ok: true, sessionId, value, receipts: [], closed: false });
  });
  const opened = await executeAgentTool('app_tool', {
    app: 'registry-mcp:squire', tool: 'repl',
    args: { url: 'https://example.com', code: 'return await page.observe();' },
  }, 'open');
  const browser = JSON.parse(JSON.parse(opened).content[0].text);
  const started = await executeAgentTool('app_tool', {
    app: 'beeline:browser_share', tool: 'start', args: { source: 'squire', sessionId: browser.sessionId, title },
  }, 'share');
  expect(sessionToolRequest).toHaveBeenCalledWith('/session', expect.objectContaining({
    action: 'mcp', tool: 'repl', args: { sessionId, code: 'return await page.share();' },
  }));
  expect(sessionToolRequest).toHaveBeenCalledWith('session', expect.objectContaining({
    action: 'operation', operation: 'postComputerSession',
    input: expect.objectContaining({ sessionId, upstreamUrl: url, expiresAt, title }),
  }));
  expect(JSON.parse(started)).toEqual({
    cardId: 'card', shareId: 'share', sessionId, status: 'live',
    message: 'The live browser card is posted in this place. Ask the person to open the card.',
  });
  expect(started).not.toContain(url);
});

it.each(['squire', 'chromium'] as const)('ends the %s card and stops a Squire share in its existing session', async source => {
  sessionEnv();
  vi.mocked(sessionCommandContext).mockResolvedValue({ roomId: 'room', requestId: 'turn' });
  vi.mocked(sessionToolRequest).mockResolvedValueOnce(source === 'squire' ? { receipt: 'squire' } : {})
    .mockResolvedValueOnce(reply({ ok: true, sessionId: 'browser-session', value: { stopped: true } }));
  const ended = await executeAgentTool('app_tool', {
    app: 'beeline:browser_share', tool: 'end', args: { sessionId: 'browser-session' },
  }, 'end');
  expect(ended).toBe('Browser share ended');
  expect(sessionToolRequest).toHaveBeenNthCalledWith(1, 'session', expect.objectContaining({
    action: 'operation', operation: 'endComputerSession',
    input: expect.objectContaining({ sessionId: 'browser-session' }),
  }));
  if (source === 'squire')
    expect(sessionToolRequest).toHaveBeenNthCalledWith(2, '/session', expect.objectContaining({
      action: 'mcp', tool: 'repl', args: { sessionId: 'browser-session', code: 'return await page.stopShare();' },
    }));
  else expect(sessionToolRequest).toHaveBeenCalledTimes(1);
});

it('validates the Squire share expiry for a live session', async () => {
  sessionEnv();
  const url = `https://share.example/s/${'a'.repeat(43)}/`;
  const expiresAt = Date.now() + 60_000;
  vi.mocked(sessionToolRequest).mockResolvedValue(reply({ ok: true, value: { url, expiresAt: new Date(expiresAt).toISOString() } }));
  expect(await squireShareEndpoint('browser-session')).toEqual({ url, expiresAt });
  expect(sessionToolRequest).toHaveBeenCalledWith('/session', {
    placeId: 'room', action: 'mcp', app: 'registry-mcp:squire', tool: 'repl',
    args: { sessionId: 'browser-session', code: 'return await page.share();' },
  });
  vi.mocked(sessionToolRequest).mockResolvedValue(reply({ ok: true, value: { url, expiresAt: 'invalid' } }));
  await expect(squireShareEndpoint('browser-session')).rejects.toThrow('no valid expiry');
});
