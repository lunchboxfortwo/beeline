/** Corners have assignments and sparse preferences, never a stored roster. */
export const CORNER_MEMBERSHIPS_SCHEMA = `
CREATE OR REPLACE FUNCTION guard_corner_membership() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.room_id IS NOT NULL AND EXISTS(SELECT 1 FROM rooms WHERE id=NEW.room_id AND parent_id IS NOT NULL) THEN
    RAISE EXCEPTION 'corner memberships are not supported; use parent Room membership' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS guard_corner_membership ON memberships;
CREATE TRIGGER guard_corner_membership BEFORE INSERT OR UPDATE OF room_id ON memberships
  FOR EACH ROW EXECUTE FUNCTION guard_corner_membership();
`;
