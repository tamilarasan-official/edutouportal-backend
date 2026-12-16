-- 0022_certificate_name_scale.sql
-- Persist the chosen name size (1 = template default) per certificate, so every
-- render — bulk generation, a row Preview, or a later regenerate — uses it. Additive.

ALTER TABLE certificates ADD COLUMN name_scale real;
