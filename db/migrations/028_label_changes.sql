-- Accessrank — the Labels tab in the client portal
--
-- portal_label_settings: which store's labels a client sees, and how many label changes a month they get.
-- portal_label_changes:  a client's edit to one label, with the photo of the new label, waiting for the team.
--                        Every change ever sent is kept, with who sent it, who decided it and when.
-- portal_label_questions: a question from the team about one label ("Please check").
-- Safe to run more than once.

BEGIN;

CREATE TABLE IF NOT EXISTS portal_label_settings (
  client_id      uuid PRIMARY KEY REFERENCES portal_clients(id) ON DELETE CASCADE,
  store          text NOT NULL,
  monthly_limit  integer CHECK (monthly_limit IS NULL OR monthly_limit >= 0),
  updated_by     text NOT NULL DEFAULT '',
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS portal_label_changes (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id     uuid NOT NULL REFERENCES portal_clients(id) ON DELETE CASCADE,
  store         text NOT NULL,
  product_key   text NOT NULL,
  product       text NOT NULL DEFAULT '',
  before        jsonb NOT NULL,
  content       jsonb NOT NULL,
  photo         bytea NOT NULL,
  photo_type    text NOT NULL,
  status        text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'returned', 'withdrawn')),
  sent_by       text NOT NULL DEFAULT '',
  sent_email    text NOT NULL DEFAULT '',
  sent_at       timestamptz NOT NULL DEFAULT now(),
  decided_by    text NOT NULL DEFAULT '',
  decided_at    timestamptz,
  reply         text NOT NULL DEFAULT ''
);
-- One change at a time for each label.
CREATE UNIQUE INDEX IF NOT EXISTS portal_label_changes_open_idx ON portal_label_changes (client_id, product_key) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS portal_label_changes_client_idx ON portal_label_changes (client_id, sent_at DESC);

CREATE TABLE IF NOT EXISTS portal_label_questions (
  client_id    uuid NOT NULL REFERENCES portal_clients(id) ON DELETE CASCADE,
  product_key  text NOT NULL,
  question     text NOT NULL,
  asked_by     text NOT NULL DEFAULT '',
  asked_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (client_id, product_key)
);

INSERT INTO schema_migrations (version) VALUES ('028_label_changes')
  ON CONFLICT (version) DO NOTHING;

COMMIT;
