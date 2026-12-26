import { lstat, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import * as privateFile from './atomic-private-file.js';
import { installCursorSessionMcp, translateCursorStreamEvent } from './cursor-acp-bridge.js';

it('installs both private Cursor MCP configs through the shared writer', async () => {
  const writer = vi.spyOn(privateFile, 'writeIsolatedHarnessFile');
  const root = await mkdtemp(join(tmpdir(), 'beeline-cursor-mcp-'));
  try {
    const env = { HOME: join(root, 'user'), CURSOR_HOME: join(root, 'cursor') };
    const primary = join(env.CURSOR_HOME, 'mcp.json');
    const mirror = join(env.HOME, '.cursor', 'mcp.json');
    const servers = [{ name: 'test', command: 'node', args: ['server.js'], env: [{ name: 'MODE', value: 'test' }] }];
    const body = JSON.stringify({
      mcpServers: { test: { command: 'node', args: ['server.js'], env: { MODE: 'test' } } },
    }, null, 2) + '\n';

    expect(await installCursorSessionMcp({ env, servers })).toBe(primary);
    for (const path of [primary, mirror]) {
      const stats = await lstat(path);
      expect(stats.isFile()).toBe(true);
      expect(stats.mode & 0o777).toBe(0o600);
      expect(await readFile(path, 'utf8')).toBe(body);
    }
    expect(writer.mock.calls.map(([path]) => path)).toEqual([primary, mirror]);
  } finally {
    writer.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});

describe('translateCursorStreamEvent', () => {
  it('translates Cursor tool_call started/completed and tool_result frames into ACP updates', () => {
    expect(
      translateCursorStreamEvent({
        type: 'tool_call',
        subtype: 'started',
        call_id: 'call-1',
        tool_call: {
          readToolCall: {
            args: { path: 'apps/body/src/room-turn-steps.ts' },
          },
        },
      }),
    ).toEqual([
      {
        sessionUpdate: 'tool_call',
        toolCallId: 'call-1',
        name: 'read',
        title: 'read',
        kind: 'read',
        status: 'in_progress',
        rawInput: { path: 'apps/body/src/room-turn-steps.ts' },
      },
    ]);

    expect(
      translateCursorStreamEvent({
        type: 'tool_call',
        subtype: 'completed',
        call_id: 'call-1',
        tool_call: {
          readToolCall: {
            args: { path: 'apps/body/src/room-turn-steps.ts' },
            result: { success: { content: 'export const x = 1;' } },
          },
        },
      }),
    ).toEqual([
      {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call-1',
        name: 'read',
        title: 'read',
        kind: 'read',
        status: 'completed',
        rawInput: { path: 'apps/body/src/room-turn-steps.ts' },
        rawOutput: { content: 'export const x = 1;' },
      },
    ]);

    expect(
      translateCursorStreamEvent({
        type: 'tool_result',
        tool_call_id: 'call-2',
        is_error: true,
        error: 'Permission denied',
      }),
    ).toEqual([
      {
        sessionUpdate: 'tool_result',
        toolCallId: 'call-2',
        status: 'failed',
        rawOutput: 'Permission denied',
      },
    ]);
  });
});
