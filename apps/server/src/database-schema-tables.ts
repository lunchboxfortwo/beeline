export const DATABASE_SCHEMA_TABLES = `
-- Single-use review sign-in codes (review-access.ts). Only a SHA-256 digest of
-- each code is stored; rows older than a day past expiry are pruned on mint.
CREATE TABLE IF NOT EXISTS review_once_codes (
  code_hash text PRIMARY KEY CHECK (code_hash ~ '^[0-9a-f]{64}$'),
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz
);
`;
