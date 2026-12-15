-- Accessrank — prospecting: the team's own new-business CRM (/portal/prospects)
--
-- Team only (master operators). Nothing a client login can fetch ever reads these tables.
--
-- * crm_prospects: one row per person at a company we might sign up. `owner` is the mailbox working
--   it (jp@ or carlos@). Both people see everything; the toggle on the page only filters.
-- * crm_events: the running history of a prospect: notes, calls, meetings, emails, stage changes.
-- * crm_pitches: the pitch and follow-up library. Bodies are plain text with light markup
--   (**bold**, [link](address), "- " lists) and merge tags.
-- * crm_signatures: one per mailbox, kept as fields. The HTML is always built from them by the server.
-- * crm_emails: every draft, sent email and reply, in both directions.
-- * crm_mailboxes: the Microsoft 365 connection for each mailbox. Tokens are encrypted before they
--   reach this table (see server/lib/crm-graph.js) and never leave the server.
-- * crm_suppressed: addresses that asked us to stop. Kept apart from crm_prospects so deleting or
--   re-importing a prospect can never bring an address back.

BEGIN;

CREATE TABLE IF NOT EXISTS crm_prospects (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  company          text NOT NULL DEFAULT '',
  website          text NOT NULL DEFAULT '',
  domain           text NOT NULL DEFAULT '',
  contact_name     text NOT NULL DEFAULT '',
  contact_title    text NOT NULL DEFAULT '',
  email            text NOT NULL DEFAULT '',
  phone            text NOT NULL DEFAULT '',
  category         text NOT NULL DEFAULT '',
  platform         text NOT NULL DEFAULT '',
  widget           text NOT NULL DEFAULT '',
  location         text NOT NULL DEFAULT '',
  priority         text NOT NULL DEFAULT 'B' CHECK (priority IN ('A', 'B', 'C')),
  stage            text NOT NULL DEFAULT 'new',
  owner            text NOT NULL DEFAULT '',
  source           text NOT NULL DEFAULT '',
  background       text NOT NULL DEFAULT '',
  next_step        text NOT NULL DEFAULT '',
  next_step_on     date,
  last_contact_at  timestamptz,
  last_contact_by  text NOT NULL DEFAULT '',
  last_contact_how text NOT NULL DEFAULT '',
  tries            integer NOT NULL DEFAULT 0,
  follow_up_at     timestamptz,
  do_not_contact   boolean NOT NULL DEFAULT false,
  sample           boolean NOT NULL DEFAULT false,
  added_by         text NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS crm_prospects_email_idx  ON crm_prospects (email);
CREATE INDEX IF NOT EXISTS crm_prospects_domain_idx ON crm_prospects (domain);
CREATE INDEX IF NOT EXISTS crm_prospects_follow_idx ON crm_prospects (follow_up_at) WHERE follow_up_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS crm_events (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz,
  prospect_id  uuid NOT NULL REFERENCES crm_prospects(id) ON DELETE CASCADE,
  happened_at  timestamptz NOT NULL DEFAULT now(),
  kind         text NOT NULL,
  detail       text NOT NULL DEFAULT '',
  actor        text NOT NULL DEFAULT '',
  actor_email  text NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS crm_events_prospect_idx ON crm_events (prospect_id, happened_at DESC);

CREATE TABLE IF NOT EXISTS crm_pitches (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  name        text NOT NULL,
  kind        text NOT NULL DEFAULT 'pitch' CHECK (kind IN ('pitch', 'followup')),
  use_for     text NOT NULL DEFAULT '' CHECK (use_for IN ('', '1', '2', 'last')),
  owner       text NOT NULL DEFAULT '',
  subject     text NOT NULL DEFAULT '',
  body        text NOT NULL DEFAULT '',
  created_by  text NOT NULL DEFAULT '',
  updated_by  text NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS crm_signatures (
  mailbox     text PRIMARY KEY,
  fields      jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  updated_by  text NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS crm_emails (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  prospect_id      uuid NOT NULL REFERENCES crm_prospects(id) ON DELETE CASCADE,
  mailbox          text NOT NULL,
  direction        text NOT NULL DEFAULT 'out' CHECK (direction IN ('out', 'in')),
  kind             text NOT NULL DEFAULT 'pitch' CHECK (kind IN ('pitch', 'followup', 'reply', 'other')),
  status           text NOT NULL DEFAULT 'draft'
                   CHECK (status IN ('draft', 'queued', 'sending', 'sent', 'failed', 'received', 'bounced')),
  try_number       integer NOT NULL DEFAULT 0,
  pitch_id         uuid REFERENCES crm_pitches(id) ON DELETE SET NULL,
  reply_to_id      uuid REFERENCES crm_emails(id) ON DELETE SET NULL,
  from_email       text NOT NULL DEFAULT '',
  from_name        text NOT NULL DEFAULT '',
  to_email         text NOT NULL DEFAULT '',
  subject          text NOT NULL DEFAULT '',
  body             text NOT NULL DEFAULT '',
  error            text NOT NULL DEFAULT '',
  written_by       text NOT NULL DEFAULT '',
  approved_by      text NOT NULL DEFAULT '',
  via              text NOT NULL DEFAULT '',
  sent_at          timestamptz,
  read_at          timestamptz,
  graph_id         text NOT NULL DEFAULT '',
  internet_id      text NOT NULL DEFAULT '',
  conversation_id  text NOT NULL DEFAULT '',
  web_link         text NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS crm_emails_prospect_idx ON crm_emails (prospect_id, created_at DESC);
CREATE INDEX IF NOT EXISTS crm_emails_status_idx   ON crm_emails (status, updated_at);
CREATE INDEX IF NOT EXISTS crm_emails_thread_idx   ON crm_emails (mailbox, conversation_id) WHERE conversation_id <> '';
-- The same message is never filed twice for one prospect, whichever machine reads the mailbox.
CREATE UNIQUE INDEX IF NOT EXISTS crm_emails_graph_idx ON crm_emails (mailbox, graph_id, prospect_id) WHERE graph_id <> '';

CREATE TABLE IF NOT EXISTS crm_mailboxes (
  mailbox        text PRIMARY KEY,
  connected_by   text NOT NULL DEFAULT '',
  connected_at   timestamptz,
  tokens         text NOT NULL DEFAULT '',
  synced_at      timestamptz,
  error          text NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS crm_suppressed (
  email       text PRIMARY KEY,
  created_at  timestamptz NOT NULL DEFAULT now(),
  reason      text NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS crm_settings (
  key         text PRIMARY KEY,
  value       jsonb NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  updated_by  text NOT NULL DEFAULT ''
);

INSERT INTO schema_migrations (version) VALUES ('026_prospecting')
  ON CONFLICT (version) DO NOTHING;

COMMIT;
