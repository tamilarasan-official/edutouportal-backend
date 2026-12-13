-- 0019_certificate_ids_audit.sql
-- Certificate ID generator + audit log (Certificate Management, phase 1).
--
--   cert_id_formats  admin-configurable ID formats per programme type, each
--                    with its own running sequence. A certificate ID is built
--                    as prefix [+ year] + zero-padded number, e.g. EDW-2026-0001.
--   cert_audit_log   who did what to a certificate (created, edited, revoked...).
--   certificates.program_type  which format a certificate was issued under.
--
-- All additive. Nothing existing is changed or deleted.

CREATE TABLE cert_id_formats (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  key          text NOT NULL UNIQUE CHECK (key ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  label        text NOT NULL,
  prefix       text NOT NULL CHECK (prefix ~ '^[A-Z0-9]{1,12}$'),
  include_year boolean NOT NULL DEFAULT true,
  year         integer NOT NULL DEFAULT extract(year FROM now()) CHECK (year BETWEEN 2000 AND 2100),
  separator    text NOT NULL DEFAULT '-' CHECK (separator IN ('-', '', '/', '_')),
  seq_padding  integer NOT NULL DEFAULT 4 CHECK (seq_padding BETWEEN 1 AND 8),
  next_seq     integer NOT NULL DEFAULT 1 CHECK (next_seq >= 1),
  sort_order   integer NOT NULL DEFAULT 0,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE cert_audit_log (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  cert_uuid      uuid REFERENCES certificates(id) ON DELETE SET NULL,
  certificate_id text,
  action         text NOT NULL,
  actor_id       uuid REFERENCES users(id) ON DELETE SET NULL,
  detail         jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX cert_audit_cert_idx ON cert_audit_log (cert_uuid, created_at DESC);
CREATE INDEX cert_audit_created_idx ON cert_audit_log (created_at DESC);

ALTER TABLE certificates ADD COLUMN program_type text;

-- A helpful starting set; every field is editable, and admins can add more.
INSERT INTO cert_id_formats (key, label, prefix, separator, seq_padding, sort_order) VALUES
  ('webinar',    'Webinar',    'EDW',  '-', 4, 10),
  ('workshop',   'Workshop',   'EDWK', '-', 4, 20),
  ('internship', 'Internship', 'EDI',  '-', 4, 30);
