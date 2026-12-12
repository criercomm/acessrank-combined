-- Accessrank — approval report drafts
--
-- portal_report_drafts: a client approval report while the team is still writing it. The content is kept as
-- structured data (sections, decisions, before/after pictures); the page the client sees is built from it
-- when the draft is published into portal_reports. Safe to run more than once.
CREATE TABLE IF NOT EXISTS portal_report_drafts (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id     uuid NOT NULL,
  title         text NOT NULL,
  data          jsonb NOT NULL DEFAULT '{}'::jsonb,
  status        text NOT NULL DEFAULT 'draft',
  report_id     uuid,
  created_by    text NOT NULL DEFAULT '',
  updated_by    text NOT NULL DEFAULT '',
  published_at  timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS portal_report_drafts_client_idx ON portal_report_drafts (client_id, updated_at DESC);

INSERT INTO schema_migrations (version) VALUES ('022_portal_report_drafts')
  ON CONFLICT (version) DO NOTHING;
