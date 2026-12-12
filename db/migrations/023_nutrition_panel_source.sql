-- Accessrank — nutrition panels: where a panel's text came from
--
-- Until now every panel was read from a product photo. Some stores keep part of the information elsewhere
-- (ingredients in the page text, or only on the packaging), so a panel can now also be text an operator
-- copied from the product page ('page') or typed in ('typed'). Those rows have no photo: image_url holds a
-- made-up "manual:<id>" value so the (store, image_url) rule still keeps every row distinct.
ALTER TABLE portal_nutrition_panels ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT 'photo';

INSERT INTO schema_migrations (version) VALUES ('023_nutrition_panel_source')
  ON CONFLICT (version) DO NOTHING;
