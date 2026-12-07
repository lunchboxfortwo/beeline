import { randomBytes } from 'node:crypto';
import type { SqlDatabase } from './database.js';
import { workflowBackfillOnce } from './workflow-cleanup.js';

export async function migrateAgentProfiles(database: SqlDatabase): Promise<void> {
  await workflowBackfillOnce(database, 'current-agent-profiles-v1', async db => {
    // Whole-row JSON allows the same migration to replay after the old columns
    // have been physically dropped. Only human usernames are copied forward.
    await db.query(`UPDATE identities person SET person_handle=to_jsonb(person)->>'handle'
      WHERE person.kind='human' AND person.person_handle IS NULL AND to_jsonb(person)->>'handle' IS NOT NULL`);
    await db.query(`
      SELECT beeline_allocate_workspace_handle(candidate.id,candidate.workspace_id,candidate.seed)
      FROM (
        SELECT DISTINCT person.id,member.workspace_id,
          COALESCE(to_jsonb(person)->>'workspace_handle_base', to_jsonb(person)->>'handle') seed
        FROM memberships member JOIN identities person ON person.id=member.identity_id
        WHERE person.kind='agent' AND member.removed_at IS NULL AND NOT EXISTS(
          SELECT 1 FROM workspace_handles address
          WHERE address.workspace_id=member.workspace_id AND address.identity_id=person.id)
        ORDER BY member.workspace_id,person.id
      ) candidate`);
    const renamed = await db.query<{
      workspace_id: string;
      addresses: { identity_id: string; previous: string; current: string }[];
    }>(`
      SELECT address.workspace_id,jsonb_agg(jsonb_build_object('identity_id',address.identity_id,
        'previous',to_jsonb(person)->>'handle','current',address.handle) ORDER BY address.identity_id) addresses
      FROM workspace_handles address JOIN identities person ON person.id=address.identity_id AND person.kind='agent'
      WHERE lower(to_jsonb(person)->>'handle')<>lower(address.handle)
      GROUP BY address.workspace_id ORDER BY address.workspace_id`);
    for (const { workspace_id, addresses } of renamed.rows) {
      await db.transaction(async tx => {
        const claim = await tx.query(`INSERT INTO workflow_backfills(name) VALUES($1)
          ON CONFLICT DO NOTHING RETURNING name`, [`current-agent-profile-mentions-v1:${workspace_id}`]);
        if (!claim.rowCount) return;
        const previous = new Set(addresses.map(row => row.previous.toLowerCase()));
        const staged: { identity_id: string; previous: string; current: string }[] = [];
        const rewrite = (who: string, from: string, to: string) =>
          tx.query('SELECT beeline_rewrite_agent_mentions($1,$2,$3,$4)', [workspace_id, who, from, to]);
        for (const row of addresses) {
          // One current handle can equal another agent's former handle.
          // Hold those replacements inside the transaction until all legacy
          // tags have been consumed, so a rename cannot redirect a tag twice.
          if (previous.has(row.current.toLowerCase())) {
            const temporary = `beeline_profile_${randomBytes(24).toString('hex')}`;
            await rewrite(row.identity_id, row.previous, temporary);
            staged.push({ ...row, previous: temporary });
          } else {
            await rewrite(row.identity_id, row.previous, row.current);
          }
        }
        for (const row of staged) await rewrite(row.identity_id, row.previous, row.current);
      });
    }
    await db.query(`UPDATE agents SET soul=soul-ARRAY['name','handle','avatar','face','face_id','avatarSeed']
      WHERE soul ?| ARRAY['name','handle','avatar','face','face_id','avatarSeed']`);
    await db.query(`UPDATE agents agent SET soul=jsonb_set(agent.soul,'{instructions}',to_jsonb(regexp_replace(
      agent.soul->>'instructions','You are [^,]+, the free starter agent of this Beeline Workspace[.] Beeline gave you',
      'You are the free starter agent of this Beeline Workspace. Beeline gave you')))
      FROM free_agents starter WHERE agent.agent_id=starter.agent_id AND
        agent.soul->>'instructions' ~ 'You are [^,]+, the free starter agent of this Beeline Workspace[.] Beeline gave you'`);
    await db.query(`UPDATE memberships member SET identity_profile=NULL
      FROM identities person WHERE person.id=member.identity_id AND person.kind='agent' AND member.identity_profile IS NOT NULL`);
    await db.query(`UPDATE corner_person_state state SET identity_profile=NULL
      FROM identities person WHERE person.id=state.identity_id AND person.kind='agent' AND state.identity_profile IS NOT NULL`);
    await db.query(`UPDATE messages SET card=beeline_message_profiles(card,room_id,false)
      WHERE card IS NOT NULL AND card IS DISTINCT FROM beeline_message_profiles(card,room_id,false)`);
    await db.query(`UPDATE rooms_mcp_event_deliveries delivery
      SET body=(delivery.body::jsonb #- '{data,author,handle}' #- '{data,author,name}' #- '{data,author,avatar}'
        #- '{data,replyRule}')::text
      WHERE delivery.message_id IS NOT NULL AND (delivery.body::jsonb->'data') ?| ARRAY['author','replyRule']`);
    await db.query(`UPDATE rooms_mcp_event_deliveries delivery SET body=jsonb_set(delivery.body::jsonb,
      '{data,next}',to_jsonb('From:'||substring(delivery.body::jsonb#>>'{data,next}'
        FROM strpos(delivery.body::jsonb#>>'{data,next}',chr(10)))))::text
      WHERE delivery.command_id IS NOT NULL AND delivery.body::jsonb#>>'{data,next}' LIKE 'From: %'`);
    await db.query(`DO $$ BEGIN
      IF to_regclass('beeline_identity_handles') IS NOT NULL THEN
        DELETE FROM beeline_identity_handles legacy USING identities person
        WHERE legacy.pubkey=person.id AND person.kind='agent';
      END IF;
    END $$`);
  });
}
