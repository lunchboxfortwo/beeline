import { ROOM_EVENT_SUBSCRIPTIONS_SCHEMA } from './agent-subscriptions.js';

/** Sparse preferences only. Access always comes from the current parent membership. */
export const CORNER_PERSON_STATE_SCHEMA = `
DROP TRIGGER IF EXISTS sync_legacy_corner_state ON memberships;
CREATE TABLE IF NOT EXISTS corner_person_state (
  corner_id uuid NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  identity_id text NOT NULL REFERENCES identities(id) ON DELETE CASCADE,
  event_subscriptions jsonb,
  subscriptions_overridden boolean NOT NULL DEFAULT false,
  identity_profile jsonb,
  push_muted boolean NOT NULL DEFAULT false,
  generation bigint NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(corner_id,identity_id)
);
DROP TRIGGER IF EXISTS sync_current_corner_state ON corner_person_state;
DROP FUNCTION IF EXISTS sync_legacy_corner_state();
DROP FUNCTION IF EXISTS sync_current_corner_state();
ALTER TABLE corner_person_state ADD COLUMN IF NOT EXISTS push_muted boolean NOT NULL DEFAULT false;
ALTER TABLE corner_person_state ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now();
CREATE INDEX IF NOT EXISTS corner_person_state_identity_idx ON corner_person_state(identity_id);

ALTER TABLE corner_person_state ADD COLUMN IF NOT EXISTS subscriptions_overridden boolean NOT NULL DEFAULT false;

${ROOM_EVENT_SUBSCRIPTIONS_SCHEMA}

-- This view is read-only. Corner access projections have no stored roster row and cannot
-- authorize themselves: even a saved preference needs a live parent member.
CREATE OR REPLACE VIEW room_access AS
SELECT member.id,member.workspace_id,member.room_id,member.identity_id,
  CASE WHEN room.direct_participants IS NULL THEN COALESCE(workspace.role,member.role) ELSE member.role END role,
  1::bigint generation,NULL::jsonb identity_profile,member.invited_by,member.joined_at,
  member.removed_at,member.push_muted,
  (SELECT COALESCE(jsonb_agg(event),'[]'::jsonb) FROM room_event_subscriptions subscription
   WHERE subscription.room_id=member.room_id AND subscription.agent_id=member.identity_id) event_subscriptions
FROM memberships member
LEFT JOIN rooms room ON room.id=member.room_id
LEFT JOIN memberships workspace ON workspace.workspace_id=member.workspace_id
  AND workspace.identity_id=member.identity_id AND workspace.room_id IS NULL AND workspace.removed_at IS NULL
WHERE member.room_id IS NULL OR room.parent_id IS NULL
UNION ALL
SELECT NULL::bigint id,corner.workspace_id,corner.id room_id,parent.identity_id,
  CASE WHEN parent_room.direct_participants IS NULL THEN COALESCE(workspace.role,parent.role) ELSE parent.role END role,
  COALESCE(state.generation,1) generation,state.identity_profile,
  parent.invited_by,COALESCE(state.created_at,parent.joined_at) joined_at,parent.removed_at,COALESCE(state.push_muted,false) push_muted,
  (SELECT COALESCE(jsonb_agg(event),'[]'::jsonb) FROM room_event_subscriptions subscription
   WHERE subscription.room_id=corner.id AND subscription.agent_id=parent.identity_id) event_subscriptions
FROM rooms corner
JOIN memberships parent ON parent.room_id=corner.parent_id AND parent.removed_at IS NULL
JOIN rooms parent_room ON parent_room.id=corner.parent_id
LEFT JOIN memberships workspace ON workspace.workspace_id=corner.workspace_id
  AND workspace.identity_id=parent.identity_id AND workspace.room_id IS NULL AND workspace.removed_at IS NULL
LEFT JOIN corner_person_state state ON state.corner_id=corner.id AND state.identity_id=parent.identity_id
WHERE corner.parent_id IS NOT NULL AND corner.archived_at IS NULL;

`;
