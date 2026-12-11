import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { expect, it, vi } from 'vitest';
import { callAgentTool } from '../../body/src/read-only-mcp-open-poll.js';
import { boundToolResult, textToolResult, TOOL_OUTPUT_CAP_BYTES } from '../../body/src/tool-output-budget.js';
import { TokenAuth, tokenHash } from './auth.js';
import { DaemonService } from './daemon-service.js';
import * as daemonWorkbench from './daemon/workbench.js';
import { LiveHub } from './live.js';
import { PhoneService } from './phone-service.js';
import { createBeelineServer } from './server.js';
import { migratedDatabase } from './test-support.js';

it('Reproduction task-list-compact: reads a full page of tasks and opens one task for history', async () => {
  const db = await migratedDatabase();
  const owner = 'a'.repeat(64), agent = 'b'.repeat(64);
  const workspace = randomUUID(), room = randomUUID();
  const token = 'bdt_task_list_compact_proof';
  const live = new LiveHub();
  vi.spyOn(daemonWorkbench, 'daemonWarmConnectorIndex').mockResolvedValue();
  const server = createBeelineServer({
    database: db, daemon: new DaemonService(db, live), live, phone: new PhoneService(db, 'http://test'),
    auth: new TokenAuth(db, async () => { throw new Error('unused'); }), mediaMaximumBytes: 1,
  });
  try {
    await db.query(`INSERT INTO identities(id,kind,name,handle) VALUES
      ($1,'human','Owner','owner'),($2,'agent','Worker','worker')`, [owner, agent]);
    await db.query('INSERT INTO agents(agent_id,owner_id) VALUES($1,$2)', [agent, owner]);
    await db.query("INSERT INTO workspaces(id,name) VALUES($1,'Beeline')", [workspace]);
    await db.query("INSERT INTO rooms(id,workspace_id,name) VALUES($1,$2,'tasks')", [room, workspace]);
    await db.query(`INSERT INTO memberships(workspace_id,room_id,identity_id,role)
      VALUES($1,NULL,$3,'member'),($1,$2,$3,'member'),($1,NULL,$4,'owner'),($1,$2,$4,'owner')`, [workspace, room, agent, owner]);
    await db.query('INSERT INTO daemon_tokens(token_hash,agent_id) VALUES($1,$2)', [tokenHash(token), agent]);
    const ids = Array.from({ length: 100 }, () => randomUUID()).sort();
    await db.query(`INSERT INTO work_items(id,room_id,state,title,objective,assignee_id,opened_by)
      SELECT id,$2,'backlog','Task-'||n,'Check the current release queue.',$3,$4
      FROM unnest($1::text[]) WITH ORDINALITY AS list(id,n)`, [ids, room, agent, owner]);
    await db.query(`INSERT INTO work_item_entries(work_item_id,author_id,kind,text)
      SELECT id,$2,'note',repeat('x',600) FROM unnest($1::text[]) id CROSS JOIN generate_series(1,5)`, [ids, owner]);
    await db.query(`INSERT INTO work_item_attachments(work_item_id,kind,name,url,added_by)
      SELECT id,'link','Evidence '||n,'https://example.test/evidence/'||n,$2
      FROM unnest($1::text[]) id CROSS JOIN generate_series(1,3) n`, [ids, owner]);
    // Notes and attachments touch updated_at. Tie the dates to exercise the ID sort.
    await db.query('UPDATE work_items SET updated_at=now() WHERE room_id=$1', [room]);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    vi.stubEnv('BEELINE_DAEMON_BASE_URL', `http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    vi.stubEnv('BEELINE_DAEMON_TOKEN', token);
    vi.stubEnv('BEELINE_DAEMON_ROOM_ID', room);
    const read = (args: object) => callAgentTool('read', { facet: 'tasks', ...args }, 'task-list-compact');
    const result = textToolResult(await read({ limit: 100 }));
    const bytes = Buffer.byteLength(JSON.stringify(result));
    expect(bytes, 'serialized MCP result must fit without truncation').toBeLessThanOrEqual(TOOL_OUTPUT_CAP_BYTES);
    expect(await boundToolResult(result)).toBe(result);
    const { tasks, next } = JSON.parse(result.content[0].text);
    expect(next).toBeUndefined();
    expect(tasks).toEqual(ids.map((id, index) => ({
      id, title: `Task-${index + 1}`, state: 'backlog', assigneeHandle: 'worker',
      objective: 'Check the current release queue.', updatedAt: expect.any(Number),
    })));

    const filtered = JSON.parse(await read({ state: 'in-progress' }));
    expect(filtered).toEqual({ tasks: [] });
    const first = JSON.parse(await read({ limit: 1, state: 'backlog' }));
    expect(first).toEqual({ tasks: tasks.slice(0, 1), next: { offset: 1 } });
    expect(JSON.parse(await read({ limit: 100, state: 'backlog', cursor: first.next })))
      .toEqual({ tasks: tasks.slice(1) });

    const detail = JSON.parse(await read({ taskId: ids[0] }));
    expect(detail.tasks).toHaveLength(1);
    expect(detail.tasks[0]).toMatchObject({
      id: ids[0],
      entries: expect.arrayContaining([expect.objectContaining({ kind: 'note', text: 'x'.repeat(600) })]),
      attachments: expect.arrayContaining([1, 2, 3].map(n => expect.objectContaining({
        kind: 'link', name: `Evidence ${n}`, url: `https://example.test/evidence/${n}`,
      }))),
    });
    expect(detail.tasks[0].attachments).toHaveLength(3);
    expect(detail.tasks[0].entries.filter((entry: { kind: string }) => entry.kind === 'note')).toHaveLength(5);
    expect(JSON.parse(await read({ taskId: randomUUID() }))).toEqual({ tasks: [] });

    const longObjective = '🗂️'.repeat(500);
    await db.query('UPDATE work_items SET objective=$1 WHERE room_id=$2', [longObjective, room]);
    const longPage = (cursor?: { offset: number }) => read({ limit: 100, cursor });
    const longResult = textToolResult(await longPage());
    expect(Buffer.byteLength(JSON.stringify(longResult))).toBeLessThanOrEqual(TOOL_OUTPUT_CAP_BYTES);
    const firstLong = JSON.parse(longResult.content[0].text);
    expect(firstLong.tasks.length).toBeGreaterThan(0);
    expect(firstLong.tasks.length).toBeLessThan(100);
    expect(firstLong.tasks).toEqual(tasks.slice(0, firstLong.tasks.length).map((task: object) => ({
      ...task, objective: longObjective,
    })));
    expect(JSON.parse(await longPage(firstLong.next)).tasks[0]).toEqual({
      ...tasks[firstLong.tasks.length], objective: longObjective,
    });
    console.info(`Demonstrated task-list-compact: ${tasks.length} complete rows in ${bytes} bytes; task history opens by ID`);
  } finally {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await db.close();
  }
}, 30_000);
