import { describe, expect, it } from 'vitest';
import { nonPortableSchemaPatterns } from '@beeline/api-contract/daemon';
import { MCP_AGENT_TOOLS, MCP_OPERATOR_TOOLS } from './rooms-mcp-agent.js';
import { ROOM_TOOLS } from './rooms-mcp.js';

describe('server MCP tool schemas compile in RE2 harnesses', () => {
  it('keeps every advertised pattern portable', () => {
    const problems = [...ROOM_TOOLS, ...MCP_AGENT_TOOLS, ...MCP_OPERATOR_TOOLS].flatMap(tool =>
      nonPortableSchemaPatterns(tool.inputSchema).map(problem => ({ tool: tool.name, ...problem })));
    expect(problems).toEqual([]);
  });

  it('keeps external MCP tool descriptions aligned with live Routines, Backlog, and parameter names', () => {
    const wake = MCP_AGENT_TOOLS.find(tool => tool.name === 'wake')!;
    const updateWork = MCP_AGENT_TOOLS.find(tool => tool.name === 'update_work')!;
    expect(wake.description).toContain('Routines');
    expect(wake.description).toContain('not listed under Routines');
    expect(wake.description).toContain('named by corner');
    expect(wake.description).not.toContain('named by thread');
    expect(wake.description).not.toContain('Schedules and subscriptions');
    expect(updateWork.description).toContain('Tasks → Backlog');
  });
});
