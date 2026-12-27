-- Undoes supabase/migrations/20261227170000_emergency_contacts.sql
--
-- DELETES EVERY CONTACT AND THEIR RECORD OF CONSENT. Export them first:
--   \copy emergency_contacts TO 'emergency_contacts.csv' CSV HEADER
--   \copy emergency_profiles TO 'emergency_profiles.csv' CSV HEADER
--   \copy emergency_texts TO 'emergency_texts.csv' CSV HEADER
-- Redeploy the previous server code first.

BEGIN;

DROP TABLE IF EXISTS emergency_code_requests;
DROP TABLE IF EXISTS emergency_texts;
DROP TABLE IF EXISTS emergency_contacts;
DROP TABLE IF EXISTS emergency_profiles;

ALTER TABLE emergency_alerts DROP CONSTRAINT IF EXISTS emergency_alerts_user_id_fkey;
ALTER TABLE emergency_alerts ADD CONSTRAINT emergency_alerts_user_id_fkey
  FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE SET NULL;

COMMIT;
