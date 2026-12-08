-- 0018_nudge_email_kind.sql
-- Allow a one-off "nudge" email: inviting people who only sent a general
-- enquiry to enrol in a paid programme. Sent from the admin on request.

ALTER TABLE email_outbox DROP CONSTRAINT IF EXISTS email_outbox_kind_check;
ALTER TABLE email_outbox ADD CONSTRAINT email_outbox_kind_check CHECK (kind IN ('confirmation', 'team', 'test', 'alert', 'nudge'));
