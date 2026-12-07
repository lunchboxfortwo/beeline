-- The preceding release moved person handles and all Workspace address reads.
ALTER TABLE identities DROP COLUMN IF EXISTS handle;
ALTER TABLE identities DROP COLUMN IF EXISTS workspace_handle_base;
