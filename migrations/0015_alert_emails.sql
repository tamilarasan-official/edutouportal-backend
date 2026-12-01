-- 0015_alert_emails.sql
-- Allow "alert" emails in the outbox: the team is emailed when WhatsApp
-- disconnects and again when it is back.

ALTER TABLE email_outbox DROP CONSTRAINT IF EXISTS email_outbox_kind_check;
ALTER TABLE email_outbox ADD CONSTRAINT email_outbox_kind_check CHECK (kind IN ('confirmation', 'team', 'test', 'alert'));
