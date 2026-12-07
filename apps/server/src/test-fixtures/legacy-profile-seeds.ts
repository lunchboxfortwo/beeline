/**
 * Existing fixtures seed identity rows with pre-cutover addresses. Transfer
 * those inputs into the current stores without depending on the production
 * migration to run again after every fixture insert.
 */
export const LEGACY_PROFILE_SEEDS = `
ALTER TABLE identities ADD COLUMN IF NOT EXISTS handle text;
ALTER TABLE identities ADD COLUMN IF NOT EXISTS workspace_handle_base text;
CREATE OR REPLACE FUNCTION seed_person_fixture_handle() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.kind='human' AND (TG_OP='UPDATE' OR NEW.handle IS NOT NULL) THEN NEW.person_handle := NEW.handle; END IF;
  RETURN NEW;
END;
$$;
CREATE OR REPLACE TRIGGER seed_person_fixture_handle BEFORE INSERT OR UPDATE OF handle ON identities
FOR EACH ROW EXECUTE FUNCTION seed_person_fixture_handle();

CREATE OR REPLACE FUNCTION seed_agent_fixture_handle() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.removed_at IS NULL THEN
    PERFORM beeline_allocate_workspace_handle(identity.id,NEW.workspace_id,
      COALESCE(beeline_workspace_handle(identity.id,NULL),identity.workspace_handle_base,identity.handle))
    FROM identities identity WHERE identity.id=NEW.identity_id AND identity.kind='agent'
      AND COALESCE(identity.workspace_handle_base,identity.handle) IS NOT NULL;
  END IF;
  RETURN NEW;
END;
$$;
CREATE OR REPLACE TRIGGER aa_seed_agent_fixture_handle BEFORE INSERT OR UPDATE OF workspace_id,identity_id,removed_at ON memberships
FOR EACH ROW EXECUTE FUNCTION seed_agent_fixture_handle();
`;
