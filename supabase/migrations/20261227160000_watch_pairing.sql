-- Watch pairing: one private token per watch, issued through a short code.
-- Undo with supabase/rollbacks/20261227160000_watch_pairing.down.sql
--
-- Safe to run before the matching server code is deployed.

BEGIN;

CREATE TABLE watch_tokens (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  token_hash       TEXT NOT NULL UNIQUE,   -- SHA-256; the token itself is never stored
  device_id        TEXT NOT NULL,
  pair_code        TEXT UNIQUE,            -- cleared once used
  pair_expires_at  TIMESTAMPTZ,
  user_id          UUID REFERENCES auth.users(id) ON DELETE CASCADE,  -- NULL until paired
  paired_at        TIMESTAMPTZ,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK ((user_id IS NULL) = (paired_at IS NULL)),
  CHECK (user_id IS NOT NULL OR (pair_code IS NOT NULL AND pair_expires_at IS NOT NULL))
);

CREATE INDEX idx_watch_tokens_user ON watch_tokens(user_id);

-- Server only: row-level security with no policies, and no client grants.
ALTER TABLE watch_tokens ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON watch_tokens FROM anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON watch_tokens TO service_role;

-- Riders' emergency positions were readable by any role with a grant.
ALTER TABLE emergency_alerts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON emergency_alerts FROM anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON emergency_alerts TO service_role;

-- Linking now needs the code shown on the watch. This policy let a signed-in
-- user claim any device ID directly, without having the watch.
DROP POLICY IF EXISTS "Users can link devices" ON garmin_devices;

COMMIT;
