import type { SqlDatabase } from './database.js';
import { notifyDeletedRoomStorageSql } from './postgres-live.js';

// Keep only the IDs needed to reclaim storage after an offline agent returns.
// The facts live for the workspace and agent's lifetime, even if either was
// offline longer than an ordinary retention window.
export const DELETED_ROOM_STORAGE_SCHEMA = `
CREATE TABLE IF NOT EXISTS deleted_room_storage (
  agent_id text NOT NULL REFERENCES identities(id) ON DELETE CASCADE,
  room_id uuid NOT NULL,
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  PRIMARY KEY (room_id, agent_id)
);
CREATE INDEX IF NOT EXISTS deleted_room_storage_agent_idx ON deleted_room_storage(agent_id);
CREATE INDEX IF NOT EXISTS deleted_room_storage_workspace_idx ON deleted_room_storage(workspace_id);
`;

/** Record chat and child IDs while they and their inherited membership still exist. */
export async function recordDeletedRoomStorage(database: SqlDatabase, roomId: string): Promise<void> {
  await database.query(
    `WITH recorded AS (
       INSERT INTO deleted_room_storage(agent_id,room_id,workspace_id)
       SELECT member.identity_id,place.id,place.workspace_id
       FROM rooms place
       JOIN memberships member ON member.room_id=$1 AND member.removed_at IS NULL
       JOIN identities agent ON agent.id=member.identity_id AND agent.kind='agent'
       WHERE place.id=$1 OR place.parent_id=$1
       ON CONFLICT DO NOTHING
       RETURNING agent_id,room_id
     )
     SELECT ${notifyDeletedRoomStorageSql()} FROM recorded`,
    [roomId],
  );
}
