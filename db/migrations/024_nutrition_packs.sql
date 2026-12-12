-- Accessrank — nutrition panels: packs made of other products
--
-- A variety pack usually holds items the store also sells singly, so its label photos repeat panels already
-- held for those products. portal_nutrition_packs records that a product is a pack and which products are
-- in it. A pack has no panel of its own: its page shows each item's approved panel, and the pack's own
-- photos are set aside. items is a list of { key, handle, product }.
CREATE TABLE IF NOT EXISTS portal_nutrition_packs (
  store        text NOT NULL,
  product_key  text NOT NULL,
  product      text NOT NULL DEFAULT '',
  handle       text NOT NULL DEFAULT '',
  product_url  text NOT NULL DEFAULT '',
  items        jsonb NOT NULL DEFAULT '[]'::jsonb,
  updated_by   text NOT NULL DEFAULT '',
  updated_at   timestamptz NOT NULL DEFAULT now(),
  sent_at      timestamptz,
  PRIMARY KEY (store, product_key)
);

INSERT INTO schema_migrations (version) VALUES ('024_nutrition_packs')
  ON CONFLICT (version) DO NOTHING;
