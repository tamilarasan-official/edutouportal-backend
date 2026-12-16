-- 0021_certificate_description.sql
-- An editable certificate body/description, set per course/webinar at generation
-- time and drawn over the template's baked paragraph. Additive.

ALTER TABLE certificates ADD COLUMN description text;
