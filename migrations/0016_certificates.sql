-- 0016_certificates.sql
-- Certificates issued by Edutou, uploaded from admin.edutou.in, so anyone can
-- check an ID on edutou.in/verify-certificate (the QR code on every
-- certificate opens edutou.in/certifications, which shows the same page).
--
-- certificate_id is stored upper-case without spaces, e.g. EDUFSF0101252.
-- New table only; nothing existing is changed.

CREATE TABLE certificates (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  certificate_id   text NOT NULL UNIQUE CHECK (certificate_id ~ '^[A-Z0-9][A-Z0-9/_-]{2,59}$'),
  holder_name      text NOT NULL DEFAULT '',
  course_code      text NOT NULL DEFAULT '',
  course_name      text NOT NULL DEFAULT '',
  issued_on        date,
  status           text NOT NULL DEFAULT 'valid' CHECK (status IN ('valid', 'revoked')),
  verify_count     integer NOT NULL DEFAULT 0,
  last_verified_at timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX certificates_created_idx ON certificates (created_at DESC);
CREATE INDEX certificates_course_idx ON certificates (course_code);
