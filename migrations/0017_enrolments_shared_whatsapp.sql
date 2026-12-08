-- 0017_enrolments_shared_whatsapp.sql
-- Allow several people to enrol for the same programme with one shared WhatsApp
-- number (e.g. classmates registering from one number). A programme's identity
-- is now the email alone. Existing rows are unaffected; nothing is deleted.

DROP INDEX IF EXISTS enrolments_programme_whatsapp_key;
CREATE INDEX IF NOT EXISTS enrolments_whatsapp_idx ON enrolments (whatsapp);
