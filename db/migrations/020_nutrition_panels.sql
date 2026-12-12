-- Accessrank — nutrition panels read from product photos, for a person to review and approve
--
-- portal_nutrition_panels: one row per product photo that turned out to be a nutrition or ingredient panel.
--   read     what the OCR read, with its checks (kept as it was, for comparison)
--   content  the values as they stand now, after any edits by the reviewer; the only thing ever exported
--   status   pending -> approved | rejected. Only approved content can be turned into page markup.
-- Team only: nothing a client login can fetch reads this table. A photo is identified by its store and
-- address, so scanning a store again updates what is still pending and never touches a reviewed panel.
CREATE TABLE IF NOT EXISTS portal_nutrition_panels (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  store           text NOT NULL,
  product         text NOT NULL DEFAULT '',
  handle          text NOT NULL DEFAULT '',
  product_url     text NOT NULL DEFAULT '',
  image_url       text NOT NULL,
  position        integer NOT NULL DEFAULT 1,
  ocr_confidence  integer NOT NULL DEFAULT 0,
  read            jsonb NOT NULL,
  content         jsonb NOT NULL,
  status          text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  note            text NOT NULL DEFAULT '',
  edited_by       text NOT NULL DEFAULT '',
  reviewed_by     text NOT NULL DEFAULT '',
  reviewed_at     timestamptz,
  UNIQUE (store, image_url)
);

CREATE INDEX IF NOT EXISTS portal_nutrition_panels_store_idx ON portal_nutrition_panels (store, status, product);

INSERT INTO schema_migrations (version) VALUES ('020_nutrition_panels')
  ON CONFLICT (version) DO NOTHING;
