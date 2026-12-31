-- Each rider's own emergency contacts, who agree to texts themselves.
-- Undo with supabase/rollbacks/20261227170000_emergency_contacts.down.sql
-- Needs 20261227160000_watch_pairing.sql first. Safe to run before the
-- matching server code is deployed.

BEGIN;

CREATE TABLE emergency_profiles (
  user_id     UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  rider_name  TEXT NOT NULL,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE emergency_contacts (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id            UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  -- Invitation. The link's token is never stored, only its hash.
  invite_hash        TEXT UNIQUE,
  invite_expires_at  TIMESTAMPTZ,

  -- Filled in by the friend, never by the rider.
  name               TEXT,
  phone              TEXT,
  consent_at         TIMESTAMPTZ,
  consent_text       TEXT,          -- the exact wording they agreed to
  code_hash          TEXT,
  code_expires_at    TIMESTAMPTZ,
  code_tries         INTEGER NOT NULL DEFAULT 0,
  confirmed_at       TIMESTAMPTZ,
  opted_out_at       TIMESTAMPTZ,

  -- Alert in progress. 'sending' means the text service hasn't answered, so the
  -- text may have gone out. "told" means they have, or may have, a text saying
  -- the rider needs help and none saying it was stopped.
  text_state         TEXT NOT NULL DEFAULT 'idle' CHECK (text_state IN ('idle', 'sending', 'accepted')),
  last_text_at       TIMESTAMPTZ,
  told               BOOLEAN NOT NULL DEFAULT false,
  last_cancel_at     TIMESTAMPTZ,

  CHECK (confirmed_at IS NULL OR (phone IS NOT NULL AND consent_at IS NOT NULL))
);

CREATE INDEX idx_emergency_contacts_user ON emergency_contacts(user_id);
CREATE UNIQUE INDEX idx_emergency_contacts_phone
  ON emergency_contacts(user_id, phone) WHERE confirmed_at IS NOT NULL;

-- One row per text we try to send. Limits code texts per rider, and shows what
-- happened after an alert. accepted is null when the text service didn't answer.
CREATE TABLE emergency_texts (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  phone        TEXT NOT NULL,
  kind         TEXT NOT NULL CHECK (kind IN ('code', 'alert', 'cancel')),
  accepted     BOOLEAN,
  provider_id  TEXT,
  error_code   TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_emergency_texts_user ON emergency_texts(user_id, created_at);

-- Limits code texts per phone number. Not linked to an account, so deleting one
-- doesn't reset the count. Holds a keyed hash of the number, for about a day.
CREATE TABLE emergency_code_requests (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  phone_hash  TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_emergency_code_requests_phone ON emergency_code_requests(phone_hash);

-- Server only.
ALTER TABLE emergency_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE emergency_contacts ENABLE ROW LEVEL SECURITY;
ALTER TABLE emergency_texts ENABLE ROW LEVEL SECURITY;
ALTER TABLE emergency_code_requests ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON emergency_profiles, emergency_contacts, emergency_texts, emergency_code_requests FROM anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON emergency_profiles, emergency_contacts, emergency_texts, emergency_code_requests TO service_role;

-- The privacy page says deleting an account deletes its data. Alerts kept the
-- rider's position with the account removed.
ALTER TABLE emergency_alerts DROP CONSTRAINT IF EXISTS emergency_alerts_user_id_fkey;
ALTER TABLE emergency_alerts ADD CONSTRAINT emergency_alerts_user_id_fkey
  FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE;

COMMIT;
