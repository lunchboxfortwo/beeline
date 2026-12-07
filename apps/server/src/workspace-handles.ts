/** Workspace reservations are the only source of agent addresses. */
export const WORKSPACE_HANDLE_SCHEMA = `
CREATE TABLE IF NOT EXISTS workspace_handles (
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  identity_id text NOT NULL REFERENCES identities(id) ON DELETE CASCADE,
  handle text NOT NULL,
  PRIMARY KEY(workspace_id,identity_id),
  UNIQUE(workspace_id,handle)
);
CREATE INDEX IF NOT EXISTS workspace_handles_identity ON workspace_handles(identity_id);

CREATE OR REPLACE FUNCTION beeline_workspace_handle(who text,place uuid)
RETURNS text LANGUAGE sql STABLE AS $$
  SELECT CASE
    WHEN identity.kind='human' THEN identity.person_handle
    WHEN place IS NOT NULL THEN
      (SELECT address.handle FROM workspace_handles address
        WHERE address.identity_id=who AND address.workspace_id=place)
    ELSE (SELECT address.handle FROM workspace_handles address
      WHERE address.identity_id=who
      ORDER BY (SELECT min(member.joined_at) FROM memberships member
        WHERE member.workspace_id=address.workspace_id
          AND member.identity_id=who AND member.removed_at IS NULL),address.workspace_id
      LIMIT 1)
    END FROM identities identity WHERE identity.id=who;
$$;
CREATE OR REPLACE FUNCTION beeline_room_handle(who text,place uuid)
RETURNS text LANGUAGE sql STABLE AS $$
  SELECT beeline_workspace_handle(who,(SELECT workspace_id FROM rooms WHERE id=place));
$$;

CREATE OR REPLACE FUNCTION beeline_allocate_workspace_handle(who text,place uuid,requested text)
RETURNS text LANGUAGE plpgsql AS $$
DECLARE preferred text; stem text; candidate text; suffix numeric := 1;
BEGIN
  IF NOT EXISTS(SELECT 1 FROM identities WHERE id=who AND kind='agent') THEN RETURN NULL; END IF;
  SELECT handle INTO candidate FROM workspace_handles WHERE workspace_id=place AND identity_id=who;
  IF candidate IS NOT NULL THEN RETURN candidate; END IF;
  -- All arrivals, including DM participants from other workspaces, reserve in
  -- the place's workspace. Serialize first reservations with other arrivals.
  PERFORM id FROM workspaces WHERE id=place FOR UPDATE;
  SELECT handle INTO candidate FROM workspace_handles WHERE workspace_id=place AND identity_id=who;
  IF candidate IS NOT NULL THEN RETURN candidate; END IF;
  PERFORM id FROM identities WHERE id=who FOR UPDATE;
  SELECT COALESCE(requested,beeline_workspace_handle(who,NULL),
    NULLIF(trim(both '_' from regexp_replace(
      regexp_replace(lower(normalize(name,NFKD)),'[[:space:]]+','_','g'),'[^a-z0-9_]','','g')),''),
    'agent') INTO preferred FROM identities WHERE id=who;
  candidate := preferred;
  stem := regexp_replace(preferred,'_[0-9]+$','');
  IF preferred ~ '_[0-9]+$' THEN suffix := substring(preferred from '([0-9]+)$')::numeric; END IF;
  LOOP
    -- Share the native global counter lock with explicit person claims. Its
    -- latest value also prevents a racing claim from reusing this reservation.
    INSERT INTO identity_handle_counters(name,n)
      VALUES(regexp_replace(candidate,'_[0-9]+$',''),
        CASE WHEN candidate ~ '_[0-9]+$' THEN substring(candidate from '([0-9]+)$')::numeric ELSE 1 END)
      ON CONFLICT(name) DO UPDATE SET n=greatest(identity_handle_counters.n,excluded.n);
    EXIT WHEN candidate NOT IN ('channel','system','review','play-review','scheduler') AND NOT EXISTS(
      SELECT 1 FROM workspace_handles WHERE workspace_id=place AND handle=candidate
      UNION ALL SELECT 1 FROM identities identity
        WHERE identity.kind='human' AND lower(identity.person_handle)=candidate
    );
    suffix := suffix+1;
    candidate := stem||'_'||suffix::text;
  END LOOP;
  INSERT INTO workspace_handles(workspace_id,identity_id,handle) VALUES(place,who,candidate);
  RETURN candidate;
END;
$$;
CREATE OR REPLACE FUNCTION beeline_assign_workspace_handle(who text,place uuid)
RETURNS text LANGUAGE sql AS $$
  SELECT beeline_allocate_workspace_handle(who,place,NULL);
$$;
CREATE OR REPLACE FUNCTION beeline_reserve_workspace_handle()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.removed_at IS NULL THEN
    PERFORM beeline_assign_workspace_handle(NEW.identity_id,NEW.workspace_id);
  END IF;
  RETURN NEW;
END;
$$;
CREATE OR REPLACE TRIGGER beeline_workspace_handle BEFORE INSERT OR UPDATE OF workspace_id,identity_id,removed_at ON memberships
FOR EACH ROW EXECUTE FUNCTION beeline_reserve_workspace_handle();

CREATE OR REPLACE FUNCTION beeline_release_workspace_handle()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='UPDATE' AND OLD.workspace_id=NEW.workspace_id AND OLD.identity_id=NEW.identity_id
    AND NEW.removed_at IS NULL THEN RETURN NULL; END IF;
  -- Releasing only deletes this member's reservation. Native row/unique locks
  -- order reuse without taking a Workspace lock after a membership/Room lock.
  DELETE FROM workspace_handles handle
    WHERE handle.workspace_id=OLD.workspace_id AND handle.identity_id=OLD.identity_id
      AND NOT EXISTS(SELECT 1 FROM memberships member
        WHERE member.workspace_id=OLD.workspace_id AND member.identity_id=OLD.identity_id
          AND member.removed_at IS NULL);
  RETURN NULL;
END;
$$;
CREATE OR REPLACE TRIGGER beeline_workspace_handle_release
AFTER DELETE OR UPDATE OF workspace_id,identity_id,removed_at ON memberships
FOR EACH ROW EXECUTE FUNCTION beeline_release_workspace_handle();
`;
