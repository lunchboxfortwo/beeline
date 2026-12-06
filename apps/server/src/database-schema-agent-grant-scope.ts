/** Runs after DATABASE_SCHEMA_AGENT_GRANTS creates the table. */
export const DATABASE_SCHEMA_AGENT_GRANT_SCOPE = `-- A "This thread" approval: 'thread' rows cover any command in their room
-- for the same agent, requester and machine until the thread closes.
-- machine_id is the agent's machine when it asked; display names can change.
ALTER TABLE agent_grants ADD COLUMN IF NOT EXISTS scope text NOT NULL DEFAULT 'exact';
ALTER TABLE agent_grants ADD COLUMN IF NOT EXISTS machine_id text;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='agent_grants'::regclass
      AND conname='agent_grants_scope_check') THEN
    ALTER TABLE agent_grants ADD CONSTRAINT agent_grants_scope_check
      CHECK (scope IN ('exact','thread') AND (scope='exact' OR (kind='command' AND machine_id IS NOT NULL))) NOT VALID;
  END IF;
END $$;
ALTER TABLE agent_grants VALIDATE CONSTRAINT agent_grants_scope_check;
CREATE INDEX IF NOT EXISTS agent_grants_thread_scope_idx ON agent_grants(room_id)
  WHERE scope='thread' AND status='approved';
`;
