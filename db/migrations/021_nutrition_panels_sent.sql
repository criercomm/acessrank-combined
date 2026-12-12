-- Nutrition panels: record when an approved panel was sent to its store (or exported in a batch file).
-- Sending never changes a panel's status or content: it stays approved. Safe to run more than once.
ALTER TABLE portal_nutrition_panels ADD COLUMN IF NOT EXISTS sent_at timestamptz;
ALTER TABLE portal_nutrition_panels ADD COLUMN IF NOT EXISTS sent_by text NOT NULL DEFAULT '';
ALTER TABLE portal_nutrition_panels ADD COLUMN IF NOT EXISTS sent_batch text NOT NULL DEFAULT '';
ALTER TABLE portal_nutrition_panels ADD COLUMN IF NOT EXISTS sent_how text NOT NULL DEFAULT '';

INSERT INTO schema_migrations (version) VALUES ('021_nutrition_panels_sent')
  ON CONFLICT (version) DO NOTHING;
