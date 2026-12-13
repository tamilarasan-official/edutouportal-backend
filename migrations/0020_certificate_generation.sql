-- 0020_certificate_generation.sql
-- Certificate templates, generated files, publishing, magic-link access and
-- email attachments (Certificate Management, phases 2-6). All additive.

-- Reusable certificate templates (image or PDF) with placeholder positions.
CREATE TABLE cert_templates (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name         text NOT NULL,
  program_type text NOT NULL DEFAULT '',            -- cert_id_formats.key, or '' for any
  file_key     text NOT NULL,                        -- storage key of the template file
  file_type    text NOT NULL CHECK (file_type IN ('image', 'pdf')),
  width        numeric NOT NULL DEFAULT 0,           -- template size, for the editor
  height       numeric NOT NULL DEFAULT 0,
  -- [{field, xPct, yPct, sizePct, align, color, bold}] positions as fractions 0..1
  placeholders jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);

-- A generation run (one upload / one program), for history.
CREATE TABLE cert_batches (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  label        text NOT NULL DEFAULT '',
  program_type text NOT NULL DEFAULT '',
  template_id  uuid REFERENCES cert_templates(id) ON DELETE SET NULL,
  total        integer NOT NULL DEFAULT 0,
  created_by   uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at   timestamptz NOT NULL DEFAULT now()
);

-- Generation / distribution / publishing fields on each certificate.
ALTER TABLE certificates
  ADD COLUMN participant_email text NOT NULL DEFAULT '',
  ADD COLUMN program_date      date,
  ADD COLUMN template_id       uuid REFERENCES cert_templates(id) ON DELETE SET NULL,
  ADD COLUMN pdf_key           text,
  ADD COLUMN file_status       text NOT NULL DEFAULT 'none' CHECK (file_status IN ('none', 'generated')),
  ADD COLUMN published         boolean NOT NULL DEFAULT false,
  ADD COLUMN download_token    text UNIQUE,
  ADD COLUMN email_status      text NOT NULL DEFAULT 'none' CHECK (email_status IN ('none', 'pending', 'sent', 'failed')),
  ADD COLUMN batch_id          uuid REFERENCES cert_batches(id) ON DELETE SET NULL;

CREATE INDEX certificates_email_idx ON certificates (lower(participant_email));
CREATE INDEX certificates_batch_idx ON certificates (batch_id);

-- Optional PDF attachment and certificate link for an outbox email.
ALTER TABLE email_outbox
  ADD COLUMN attachment_key  text,
  ADD COLUMN attachment_name text,
  ADD COLUMN certificate_id  uuid REFERENCES certificates(id) ON DELETE SET NULL;

ALTER TABLE email_outbox DROP CONSTRAINT IF EXISTS email_outbox_kind_check;
ALTER TABLE email_outbox ADD CONSTRAINT email_outbox_kind_check CHECK (kind IN ('confirmation', 'team', 'test', 'alert', 'nudge', 'certificate'));
