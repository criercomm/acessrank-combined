-- Accessrank — nutrition panels: a product reviewed as one, from several photos
--
-- When a product's information is spread over several photos, an operator can review it as one product:
-- a single assembled record (source 'assembled') holds the nutrition facts, ingredients and allergen line,
-- each taken from the photo that carries it. Once that record is approved, the photos it was built from
-- are 'set_aside': kept, shown, but no longer waiting for review or sent on their own.
ALTER TABLE portal_nutrition_panels DROP CONSTRAINT IF EXISTS portal_nutrition_panels_status_check;
ALTER TABLE portal_nutrition_panels ADD CONSTRAINT portal_nutrition_panels_status_check
  CHECK (status IN ('pending', 'approved', 'rejected', 'set_aside'));

INSERT INTO schema_migrations (version) VALUES ('025_nutrition_set_aside')
  ON CONFLICT (version) DO NOTHING;
