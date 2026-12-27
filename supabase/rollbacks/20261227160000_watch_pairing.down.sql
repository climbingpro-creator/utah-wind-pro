-- Undoes supabase/migrations/20261227160000_watch_pairing.sql
--
-- Deletes every watch pairing: riders must pair again afterwards.
-- Row-level security stays on for emergency_alerts on purpose. Turning it off
-- would expose riders' positions, and the older server code works with it on.
-- Redeploy the previous server code first.

BEGIN;

DROP TABLE IF EXISTS watch_tokens;

DROP POLICY IF EXISTS "Users can link devices" ON garmin_devices;
CREATE POLICY "Users can link devices"
  ON garmin_devices FOR INSERT
  WITH CHECK (auth.uid() = user_id);

COMMIT;
