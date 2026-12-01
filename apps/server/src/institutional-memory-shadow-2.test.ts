import { stubMemoryEmbeddings } from './test-fixtures/memory-embeddings.test-support.js';
import { describe, expect, it, startQueuedTurn, createAgentCommand, ROOM, OTHER_ROOM, AGENT, OTHER_AGENT, OTHER_HUMAN, MESSAGE, database, liveDaemon, enrollLive, openTurn, rootFixture } from './test-support-institutional-memory-shadow.test-support.js';

describe('institutional memory phase-0 shadow capture', () => {

  it('saves and updates facts under distinct keys even when most words overlap', async () => {
    await enrollLive();
    const turn = await openTurn('duplicate-turn');
    const daemon = liveDaemon();
    const base = {
      ...turn,
      agentId: AGENT,
      memoryKind: 'workspace_fact',
      sourceMessageIds: [MESSAGE],
      personAsked: false,
      confidence: 0.9,
    } as const;
    const original = await daemon.execute(
      'saveInstitutionalMemory',
      {
        ...base,
        canonicalKey: 'deploy.marker',
        body: 'Release migrations write the schema marker last.',
        keywords: ['release', 'marker'],
      },
      AGENT,
    );
    const duplicate = {
      ...base,
      canonicalKey: 'deploy.marker-order',
      body: 'Release migrations write the schema marker first.',
      keywords: ['marker'],
    };
    await expect(daemon.execute('saveInstitutionalMemory', duplicate, AGENT))
      .resolves.toMatchObject({ version: 1 });
    expect((await rootFixture.database.query(
      `SELECT body FROM institutional_memory_items WHERE canonical_key='deploy.marker-order'`,
    )).rows).toEqual([{ body: duplicate.body }]);

    // A different fact that only shares a keyword is not a duplicate.
    await expect(
      daemon.execute(
        'saveInstitutionalMemory',
        {
          ...base,
          canonicalKey: 'deploy.marker-location',
          body: 'Marker files live under the ops directory.',
          keywords: ['marker'],
        },
        AGENT,
      ),
    ).resolves.toMatchObject({ version: 1 });
    // Exact item/version updates still work.
    await expect(
      daemon.execute(
        'updateInstitutionalMemory',
        {
          ...turn,
          agentId: AGENT,
          itemId: original.itemId,
          version: original.version,
          body: duplicate.body,
          keywords: ['release', 'marker'],
          sourceMessageIds: [MESSAGE],
          personAsked: false,
        },
        AGENT,
      ),
    ).resolves.toMatchObject({ version: 2 });
  });
});
describe('institutional memory authority for agent-started turns', () => {
  it('serves the per-turn snapshot for a turn started by a schedule or event wake, whose root message is agent-authored', async () => {
    stubMemoryEmbeddings();
    await enrollLive();
    const humanTurn = await openTurn('human-write-turn');
    await liveDaemon().execute(
      'saveInstitutionalMemory',
      {
        ...humanTurn,
        agentId: AGENT,
        memoryKind: 'workspace_fact',
        canonicalKey: 'deploy.release-marker-last',
        body: 'The release migration writes its schema marker last.',
        keywords: ['release', 'migration', 'marker'],
        sourceMessageIds: [MESSAGE],
        personAsked: false,
        confidence: 0.95,
      },
      AGENT,
    );

    // A schedule, event, or workflow-handoff wake is authored by an agent,
    // not a human; the snapshot must still serve for that turn.
    const scheduleRoot = 'schedule-wake-root';
    await rootFixture.database.query(
      `INSERT INTO messages(id,room_id,author_id,text) VALUES($1,$2,$3,'daily triage sweep: check the release migration marker')`,
      [scheduleRoot, ROOM, OTHER_AGENT],
    );
    const scheduleTurn = await openTurn('schedule-turn', scheduleRoot);
    const context = await liveDaemon().execute('getInstitutionalContext', scheduleTurn, AGENT);
    expect(context.text).toContain('schema marker last');
  });


  it('refuses the per-turn snapshot when the root message\'s chat is in another Workspace than the calling chat', async () => {
    await enrollLive();
    const crossRoot = 'cross-workspace-root';
    await rootFixture.database.query(
      `INSERT INTO messages(id,room_id,author_id,text) VALUES($1,$2,$3,'unrelated other-workspace message')`,
      [crossRoot, OTHER_ROOM, OTHER_HUMAN],
    );
    const command = await createAgentCommand(rootFixture.database, {
      roomId: ROOM,
      agentId: AGENT,
      sourceMessageId: crossRoot,
      reason: 'test',
      id: 'cross-workspace-turn',
    });
    await startQueuedTurn(rootFixture.database, ROOM, AGENT, command!.id);
    await expect(
      liveDaemon().execute(
        'getInstitutionalContext',
        { roomId: ROOM, requestId: 'cross-workspace-turn' },
        AGENT,
      ),
    ).rejects.toThrow(/requester authority is unavailable/);
  });
});
