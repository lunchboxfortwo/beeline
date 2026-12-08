import type { SqlDatabase } from '../database.js';

export const AGENT_MENTION_BACKFILL_SCHEMA = `
CREATE TABLE IF NOT EXISTS agent_profile_mention_progress (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  plan jsonb NOT NULL,
  target text,
  cursor text[]
);

-- Match against the original string. In a chain such as @old -> @next ->
-- @final, each original tag is replaced once and no temporary tag is stored.
CREATE OR REPLACE FUNCTION beeline_migrate_agent_mentions(value text, mapping jsonb)
RETURNS text LANGUAGE sql IMMUTABLE STRICT AS $mention$
  WITH pattern AS (
    SELECT '(?<![[:alnum:]_@+.-])'||(mapping->>'pattern')||'(?![[:alnum:]_-])' AS regex
  )
  SELECT CASE WHEN value ~* regex THEN (
    SELECT string_agg(part.fragment||COALESCE('@'||(mapping->'handles'->>lower(substr(hit.tag[1],2))),''),
      '' ORDER BY part.position)
    FROM regexp_split_to_table(value,regex,'i') WITH ORDINALITY AS part(fragment,position)
    LEFT JOIN regexp_matches(value,regex,'gi') WITH ORDINALITY AS hit(tag,position) USING (position)
  ) ELSE value END FROM pattern;
$mention$;

CREATE OR REPLACE FUNCTION beeline_migrate_agent_mentions(value jsonb, mapping jsonb)
RETURNS jsonb LANGUAGE sql IMMUTABLE STRICT AS $mention$
  SELECT CASE jsonb_typeof(value)
    WHEN 'string' THEN to_jsonb(beeline_migrate_agent_mentions(value #>> '{}',mapping))
    WHEN 'array' THEN (SELECT COALESCE(jsonb_agg(beeline_migrate_agent_mentions(item,mapping) ORDER BY position),'[]')
      FROM jsonb_array_elements(value) WITH ORDINALITY AS parts(item,position))
    WHEN 'object' THEN (SELECT COALESCE(jsonb_object_agg(key,beeline_migrate_agent_mentions(item,mapping)),'{}')
      FROM jsonb_each(value) AS parts(key,item))
    ELSE value END
$mention$;
`;

const WORKSPACE_MARKER = 'current-agent-profile-mentions-v1:';
const BATCH_SIZE = 500;

interface Target {
  table: string;
  scope: 'room' | 'workspace' | 'agent';
  columns: string[];
  key?: [column: string, type: 'uuid' | 'text'][];
}

const targets: Target[] = [
  { table: 'messages', scope: 'room',
    columns: ['text', 'card', 'system_event', 'system_transcript', 'legacy_event', 'activity'] },
  { table: 'agent_commands', scope: 'room', columns: ['message', 'private_payload'] },
  { table: 'rooms_mcp_event_deliveries', scope: 'room', columns: ['body'], key: [['event_id', 'text']] },
  { table: 'work_questions', scope: 'room', columns: ['question', 'brief'], key: [['message_id', 'text']] },
  { table: 'room_choices', scope: 'workspace', columns: ['prompt', 'constraint_text', 'options'], key: [['id', 'uuid']] },
  { table: 'workspace_join_notifications', scope: 'workspace', columns: ['text'] },
  { table: 'agent_turn_traces', scope: 'room', columns: ['trace'],
    key: [['room_id', 'uuid'], ['request_id', 'text'], ['agent_id', 'text']] },
  { table: 'agent_schedules', scope: 'workspace', columns: ['message'], key: [['id', 'uuid']] },
  { table: 'agents', scope: 'agent', columns: ['soul'], key: [['agent_id', 'text']] },
];

function batchSql({ table, scope, columns, key = [['id', 'text']] }: Target, hasCursor: boolean) {
  const keys = key.map(([column]) => column);
  const targetKeys = keys.map(column => `target.${column}`);
  const fields = columns.map(column => `target.${column}`);
  const after = key.map(([, type], index) => `($2::text[])[${index + 1}]::${type}`);
  const scopeKey = scope === 'room' ? 'room.workspace_id'
    : scope === 'workspace' ? 'target.workspace_id' : 'target.agent_id';
  return `
    WITH batch AS MATERIALIZED (
      SELECT ${keys.join(',')} FROM ${table}
      ${hasCursor ? `WHERE ROW(${keys.join(',')}) > ROW(${after.join(',')})` : ''}
      ORDER BY ${keys.join(',')} LIMIT ${BATCH_SIZE}
    ), candidates AS MATERIALIZED (
      SELECT ${[...targetKeys, ...fields].join(',')}, scope.mapping
      FROM batch JOIN ${table} target USING (${keys.join(',')})
      ${scope === 'room' ? 'JOIN rooms room ON room.id=target.room_id' : ''}
      CROSS JOIN LATERAL (SELECT $1::jsonb->'${scope === 'agent' ? 'agents' : 'workspaces'}'->(${scopeKey})::text AS mapping) scope
      WHERE concat_ws(' ', ${fields.join(',')}) ~* (scope.mapping->>'pattern')
      FOR NO KEY UPDATE OF target
    ), changes AS MATERIALIZED (
      SELECT ${keys.join(',')},
        ${columns.map(column => `beeline_migrate_agent_mentions(${column},mapping) AS ${column}`).join(',')}
      FROM candidates
    ), rewritten AS (
      UPDATE ${table} target SET ${columns.map(column => `${column}=changes.${column}`).join(',')}
      FROM changes WHERE ${keys.map(column => `target.${column}=changes.${column}`).join(' AND ')}
      AND ROW(${fields.join(',')}) IS DISTINCT FROM ROW(${columns.map(column => `changes.${column}`).join(',')})
    )
    SELECT ARRAY[${keys.map(column => `${column}::text`).join(',')}] AS cursor
    FROM batch ORDER BY ${keys.map(column => `${column} DESC`).join(',')} LIMIT 1`;
}

type Mapping = { handles: Record<string, string>; pattern: string };

function mapping(handles: Map<string, string>): Mapping {
  return { handles: Object.fromEntries(handles), pattern: `@(?:${[...handles.keys()].join('|')})` };
}

async function savePlan(database: SqlDatabase): Promise<void> {
  const { rows } = await database.query<{
    workspace_id: string; identity_id: string; previous: string; current: string;
  }>(`
    SELECT address.workspace_id,address.identity_id,legacy.previous,address.handle AS current
    FROM workspace_handles address
    JOIN identities person ON person.id=address.identity_id AND person.kind='agent'
    CROSS JOIN LATERAL (SELECT to_jsonb(person)->>'handle' AS previous) legacy
    WHERE lower(legacy.previous)<>lower(address.handle)
      AND legacy.previous ~ '^[a-zA-Z0-9_-]+$' AND address.handle ~ '^[a-zA-Z0-9_-]+$'
      AND NOT EXISTS (SELECT 1 FROM workflow_backfills WHERE name=$1||address.workspace_id::text)
      AND NOT EXISTS (SELECT 1 FROM agent_profile_mention_progress)
    ORDER BY address.workspace_id,address.identity_id`, [WORKSPACE_MARKER]);
  if (!rows.length) return;

  const workspaces = new Map<string, Map<string, string>>();
  const agents = new Map<string, Mapping>();
  const oldHandles = new Set<string>();
  for (const { workspace_id, identity_id, previous, current } of rows) {
    const old = previous.toLowerCase();
    const handles = workspaces.get(workspace_id) ?? new Map<string, string>();
    if (!handles.has(old)) handles.set(old, current);
    workspaces.set(workspace_id, handles);
    // A soul uses the agent's first pending Workspace, as in the original migration.
    if (!agents.has(identity_id)) agents.set(identity_id, mapping(new Map([[old, current]])));
    oldHandles.add(previous);
  }
  await database.query(`
    INSERT INTO agent_profile_mention_progress(plan,target) VALUES($1,$2) ON CONFLICT DO NOTHING`, [{
    workspaces: Object.fromEntries([...workspaces].map(([id, handles]) => [id, mapping(handles)])),
    agents: Object.fromEntries(agents),
    oldHandles: [...oldHandles],
  }, targets[0]!.table]);
}

export async function backfillAgentProfileMentions(database: SqlDatabase): Promise<void> {
  await savePlan(database);
  while (await database.transaction(rewriteBatch)) {
    // The next batch starts only after the row writes and cursor commit together.
  }
}

async function rewriteBatch(tx: SqlDatabase): Promise<boolean> {
  const { rows: [progress] } = await tx.query<{ plan: object; target: string; cursor: string[] | null }>(`
    SELECT plan,target,cursor FROM agent_profile_mention_progress WHERE singleton AND target IS NOT NULL FOR UPDATE`);
  if (!progress) return false;
  const index = targets.findIndex(item => item.table === progress.target);
  const target = targets[index];
  if (!target) throw new Error(`Unknown agent mention backfill target: ${progress.target}`);

  await tx.query(`SELECT set_config('beeline.profile_rewrite','on',true),
    set_config('statement_timeout',
      CASE WHEN current_setting('statement_timeout')::interval = interval '0'
              OR current_setting('statement_timeout')::interval > interval '2 seconds'
        THEN '2s' ELSE current_setting('statement_timeout') END,true)`);
  const { rows: [batch] } = await tx.query<{ cursor: string[] }>(
    batchSql(target, progress.cursor !== null),
    progress.cursor ? [progress.plan, progress.cursor] : [progress.plan],
  );
  if (batch) {
    await tx.query('UPDATE agent_profile_mention_progress SET cursor=$1', [batch.cursor]);
    return true;
  }
  const next = targets[index + 1];
  if (next) {
    await tx.query('UPDATE agent_profile_mention_progress SET target=$1,cursor=NULL', [next.table]);
    return true;
  }
  await tx.query(`DELETE FROM identity_handle_counters counter
    WHERE counter.name IN (SELECT jsonb_array_elements_text(plan->'oldHandles') FROM agent_profile_mention_progress)
      AND NOT EXISTS(SELECT 1 FROM workspace_handles address WHERE address.handle=counter.name)
      AND NOT EXISTS(SELECT 1 FROM identities person WHERE person.person_handle=counter.name)`);
  await tx.query(`INSERT INTO workflow_backfills(name)
    SELECT $1||jsonb_object_keys(plan->'workspaces') FROM agent_profile_mention_progress ON CONFLICT DO NOTHING`,
  [WORKSPACE_MARKER]);
  await tx.query(`UPDATE agent_profile_mention_progress SET plan='{}',target=NULL,cursor=NULL`);
  return false;
}
