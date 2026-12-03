export const ROOM_COVERAGE_SCHEMA = `
-- Lock-free per-write coverage sequence shared by messages and agent_turns.
-- Adding the column with a constant default avoids rewriting busy tables;
-- setting the default and installing BEFORE INSERT OR UPDATE triggers advances
-- coverage_seq without taking any row lock on rooms.
CREATE SEQUENCE IF NOT EXISTS room_coverage_seq;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS coverage_seq bigint NOT NULL DEFAULT 0;
ALTER TABLE messages ALTER COLUMN coverage_seq SET DEFAULT nextval('room_coverage_seq');
ALTER TABLE messages ADD COLUMN IF NOT EXISTS initial_coverage_seq bigint;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS prev_coverage_seq bigint;
ALTER TABLE agent_turns ADD COLUMN IF NOT EXISTS coverage_seq bigint NOT NULL DEFAULT 0;
ALTER TABLE agent_turns ALTER COLUMN coverage_seq SET DEFAULT nextval('room_coverage_seq');
ALTER TABLE agent_turns ADD COLUMN IF NOT EXISTS initial_coverage_seq bigint;
ALTER TABLE agent_turns ADD COLUMN IF NOT EXISTS prev_coverage_seq bigint;
CREATE OR REPLACE FUNCTION room_bump_coverage_seq() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.initial_coverage_seq IS NULL THEN
    NEW.initial_coverage_seq := OLD.coverage_seq;
  END IF;
  NEW.prev_coverage_seq := OLD.coverage_seq;
  NEW.coverage_seq := nextval('room_coverage_seq');
  RETURN NEW;
END
$$;
DROP TRIGGER IF EXISTS messages_bump_coverage_seq ON messages;
CREATE TRIGGER messages_bump_coverage_seq BEFORE UPDATE ON messages
  FOR EACH ROW EXECUTE FUNCTION room_bump_coverage_seq();
DROP TRIGGER IF EXISTS agent_turns_bump_coverage_seq ON agent_turns;
CREATE TRIGGER agent_turns_bump_coverage_seq BEFORE UPDATE ON agent_turns
  FOR EACH ROW EXECUTE FUNCTION room_bump_coverage_seq();
CREATE INDEX IF NOT EXISTS messages_room_conversation_page_idx ON messages(room_id,created_at DESC,id DESC)
  WHERE presentation<>'activity' OR durable_fact IS NOT NULL OR
    (COALESCE(turn_id,request_id) IS NOT NULL AND activity @> '[{"kind":"tool"}]'::jsonb);
CREATE INDEX IF NOT EXISTS messages_activity_turn_page_idx ON messages
  (room_id,author_id,COALESCE(turn_id,request_id),(durable_fact IS NOT NULL) DESC,created_at DESC,id DESC) WHERE presentation='activity';
CREATE INDEX IF NOT EXISTS messages_room_coverage_seq_idx ON messages(room_id, coverage_seq);
CREATE INDEX IF NOT EXISTS messages_room_transcript_idx ON messages(room_id, created_at DESC, id DESC)
  WHERE presentation <> 'activity' OR durable_fact IS NOT NULL;
CREATE INDEX IF NOT EXISTS agent_turns_room_coverage_seq_idx ON agent_turns(room_id, coverage_seq);

-- The room row in this table serializes coverage advances with the writes
-- they describe. A late sequence or a physical deletion requires a snapshot.
CREATE TABLE IF NOT EXISTS room_coverage (
  room_id uuid PRIMARY KEY REFERENCES rooms(id) ON DELETE CASCADE,
  seq bigint NOT NULL,
  replay_floor bigint NOT NULL
);
INSERT INTO room_coverage(room_id, seq, replay_floor)
SELECT id, nextval('room_coverage_seq'), 0 FROM rooms room
WHERE NOT EXISTS (SELECT 1 FROM room_coverage WHERE room_id=room.id)
ON CONFLICT DO NOTHING;

CREATE OR REPLACE FUNCTION advance_room_coverage(target uuid, first_seq bigint, last_seq bigint, reset boolean)
RETURNS void LANGUAGE sql AS $$
  INSERT INTO room_coverage(room_id,seq,replay_floor)
  SELECT id,last_seq,CASE WHEN reset THEN last_seq ELSE 0 END FROM rooms WHERE id=target
  ON CONFLICT(room_id) DO UPDATE SET
    seq=GREATEST(room_coverage.seq+1,EXCLUDED.seq),
    replay_floor=CASE WHEN reset OR first_seq<=room_coverage.seq
      THEN GREATEST(room_coverage.seq+1,EXCLUDED.seq) ELSE room_coverage.replay_floor END
$$;
CREATE OR REPLACE FUNCTION record_room_coverage() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE batch record;
BEGIN
  IF TG_OP='DELETE' THEN
    FOR batch IN SELECT DISTINCT room_id FROM removed ORDER BY room_id LOOP
      PERFORM advance_room_coverage(batch.room_id,0,nextval('room_coverage_seq'),true);
    END LOOP;
  ELSE
    FOR batch IN SELECT room_id,min(coverage_seq) first_seq,max(coverage_seq) last_seq
      FROM written GROUP BY room_id ORDER BY room_id LOOP
      PERFORM advance_room_coverage(batch.room_id,batch.first_seq,batch.last_seq,false);
    END LOOP;
  END IF;
  RETURN NULL;
END
$$;
-- A moved or renamed row can no longer be replayed under its original key.
CREATE OR REPLACE FUNCTION reset_old_room_coverage() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM advance_room_coverage(OLD.room_id,0,nextval('room_coverage_seq'),true);
  RETURN NULL;
END
$$;
DROP TRIGGER IF EXISTS messages_coverage_insert ON messages;
CREATE TRIGGER messages_coverage_insert AFTER INSERT ON messages
  REFERENCING NEW TABLE AS written FOR EACH STATEMENT EXECUTE FUNCTION record_room_coverage();
DROP TRIGGER IF EXISTS messages_coverage_update ON messages;
CREATE TRIGGER messages_coverage_update AFTER UPDATE ON messages
  REFERENCING NEW TABLE AS written FOR EACH STATEMENT EXECUTE FUNCTION record_room_coverage();
DROP TRIGGER IF EXISTS messages_coverage_delete ON messages;
CREATE TRIGGER messages_coverage_delete AFTER DELETE ON messages
  REFERENCING OLD TABLE AS removed FOR EACH STATEMENT EXECUTE FUNCTION record_room_coverage();
DROP TRIGGER IF EXISTS agent_turns_coverage_insert ON agent_turns;
CREATE TRIGGER agent_turns_coverage_insert AFTER INSERT ON agent_turns
  REFERENCING NEW TABLE AS written FOR EACH STATEMENT EXECUTE FUNCTION record_room_coverage();
DROP TRIGGER IF EXISTS agent_turns_coverage_update ON agent_turns;
CREATE TRIGGER agent_turns_coverage_update AFTER UPDATE ON agent_turns
  REFERENCING NEW TABLE AS written FOR EACH STATEMENT EXECUTE FUNCTION record_room_coverage();
DROP TRIGGER IF EXISTS agent_turns_coverage_delete ON agent_turns;
CREATE TRIGGER agent_turns_coverage_delete AFTER DELETE ON agent_turns
  REFERENCING OLD TABLE AS removed FOR EACH STATEMENT EXECUTE FUNCTION record_room_coverage();
DROP TRIGGER IF EXISTS messages_coverage_move ON messages;
CREATE TRIGGER messages_coverage_move AFTER UPDATE OF room_id,id ON messages
  FOR EACH ROW WHEN (OLD.room_id IS DISTINCT FROM NEW.room_id OR OLD.id IS DISTINCT FROM NEW.id)
  EXECUTE FUNCTION reset_old_room_coverage();
DROP TRIGGER IF EXISTS agent_turns_coverage_move ON agent_turns;
CREATE TRIGGER agent_turns_coverage_move AFTER UPDATE OF room_id,request_id ON agent_turns
  FOR EACH ROW WHEN (OLD.room_id IS DISTINCT FROM NEW.room_id OR OLD.request_id IS DISTINCT FROM NEW.request_id)
  EXECUTE FUNCTION reset_old_room_coverage();

-- A callsite in another conversation can hide or reveal a parent opening card.
CREATE OR REPLACE FUNCTION reset_callsite_parent_coverage() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE source messages; parent uuid;
BEGIN
  IF TG_ARGV[0]='old' THEN source := OLD; ELSE source := NEW; END IF;
  IF source.card->>'cornerId' ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' THEN
    SELECT parent_id INTO parent FROM rooms WHERE id=(source.card->>'cornerId')::uuid;
    IF parent IS NOT NULL AND parent<>source.room_id THEN
      PERFORM advance_room_coverage(parent,0,nextval('room_coverage_seq'),true);
    END IF;
  END IF;
  RETURN NULL;
END
$$;
CREATE OR REPLACE FUNCTION is_coverage_callsite(kind text, payload jsonb)
RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT kind='daemon-fact' AND payload->>'sourceMessageId' IS NOT NULL
    AND payload->>'type' IN ('corner-open','corner-complete')
$$;
DROP TRIGGER IF EXISTS messages_callsite_insert_new ON messages;
CREATE TRIGGER messages_callsite_insert_new AFTER INSERT ON messages
  FOR EACH ROW WHEN (is_coverage_callsite(NEW.card_type,NEW.card))
  EXECUTE FUNCTION reset_callsite_parent_coverage('new');
DROP TRIGGER IF EXISTS messages_callsite_delete_old ON messages;
CREATE TRIGGER messages_callsite_delete_old AFTER DELETE ON messages
  FOR EACH ROW WHEN (is_coverage_callsite(OLD.card_type,OLD.card))
  EXECUTE FUNCTION reset_callsite_parent_coverage('old');
DROP TRIGGER IF EXISTS messages_callsite_update_old ON messages;
CREATE TRIGGER messages_callsite_update_old AFTER UPDATE OF room_id,card_type,card ON messages
  FOR EACH ROW WHEN (is_coverage_callsite(OLD.card_type,OLD.card))
  EXECUTE FUNCTION reset_callsite_parent_coverage('old');
DROP TRIGGER IF EXISTS messages_callsite_update_new ON messages;
CREATE TRIGGER messages_callsite_update_new AFTER UPDATE OF room_id,card_type,card ON messages
  FOR EACH ROW WHEN (is_coverage_callsite(NEW.card_type,NEW.card))
  EXECUTE FUNCTION reset_callsite_parent_coverage('new');

`;
