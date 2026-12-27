-- Accessrank — small previews for the social media library
--
-- The library showed every original at 140 pixels wide, so opening it pulled every full-size image out of the
-- database. A small JPEG of each uploaded image is now made once and kept here as format 'thumb'.

BEGIN;

ALTER TABLE social_renders DROP CONSTRAINT IF EXISTS social_renders_format_check;
ALTER TABLE social_renders ADD CONSTRAINT social_renders_format_check
  CHECK (format IN ('square', 'portrait', 'story', 'landscape', 'thumb'));

INSERT INTO schema_migrations (version) VALUES ('027_social_thumbs')
  ON CONFLICT (version) DO NOTHING;

COMMIT;
