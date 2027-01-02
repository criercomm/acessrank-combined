-- Accessrank — the Blog tab in the client portal
--
-- client_blog_settings: which clients have a Blog tab, whose name goes on posts, the sources they rely on and how
--                       many posts a month they get.
-- client_blog_posts:    a client's posts, from first draft to live. A draft is only ever seen in the portal.
-- Safe to run more than once.

BEGIN;

CREATE TABLE IF NOT EXISTS client_blog_settings (
  client_id      uuid PRIMARY KEY REFERENCES portal_clients(id) ON DELETE CASCADE,
  brand          text NOT NULL,
  site_url       text NOT NULL,
  about          text NOT NULL DEFAULT '',
  byline         text NOT NULL DEFAULT '',
  sources        jsonb NOT NULL DEFAULT '[]',
  monthly_limit  integer CHECK (monthly_limit IS NULL OR monthly_limit >= 0),
  updated_by     text NOT NULL DEFAULT '',
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS client_blog_posts (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id     uuid NOT NULL REFERENCES portal_clients(id) ON DELETE CASCADE,
  status        text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'approved', 'live')),
  title         text NOT NULL DEFAULT '',
  summary       text NOT NULL DEFAULT '',
  body_md       text NOT NULL DEFAULT '',
  social        text NOT NULL DEFAULT '',
  products      jsonb NOT NULL DEFAULT '[]',
  sources       jsonb NOT NULL DEFAULT '[]',
  ai            boolean NOT NULL DEFAULT false,
  photo         bytea,
  photo_type    text NOT NULL DEFAULT '',
  photo_alt     text NOT NULL DEFAULT '',
  approved_by   text NOT NULL DEFAULT '',
  approved_at   timestamptz,
  live_url      text NOT NULL DEFAULT '',
  error         text NOT NULL DEFAULT '',
  created_by    text NOT NULL DEFAULT '',
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS client_blog_posts_client_idx ON client_blog_posts (client_id, updated_at DESC);

INSERT INTO schema_migrations (version) VALUES ('030_client_blog')
  ON CONFLICT (version) DO NOTHING;

COMMIT;
