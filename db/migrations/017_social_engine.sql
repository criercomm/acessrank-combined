-- Accessrank — social posting engine and blog
--
-- * social_posts: one row per weekly post (the "hero" story). version goes up on every edit to the
--   post, its designs or its platform versions; approvals are recorded against a version, so an
--   edit after approval clears them.
-- * social_variants: the post as it goes out on one platform (LinkedIn page, Facebook, Instagram
--   feed, Instagram Story, X, or a personal LinkedIn reshare that is posted by hand).
-- * social_assets: designs built in the content builder (layout JSON, one row per slide) and
--   uploaded images and videos. social_renders holds each design rendered at each platform size.
-- * social_approvals: who approved which version. social_log: what happened, for the activity list.
-- * blog_posts: articles for accessrank.ai/blog, written in Markdown in the portal.
-- Team only: no client route reads any of these tables.

BEGIN;

CREATE TABLE IF NOT EXISTS social_posts (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  plan_date        date,
  bucket           text NOT NULL DEFAULT 'lawsuit',
  title            text NOT NULL DEFAULT '',
  angle            text NOT NULL DEFAULT '',
  cta              text NOT NULL DEFAULT 'check',
  status           text NOT NULL DEFAULT 'idea'
                     CHECK (status IN ('idea', 'draft', 'review', 'approved', 'scheduled', 'published', 'held')),
  notes            text NOT NULL DEFAULT '',
  sources          jsonb NOT NULL DEFAULT '[]'::jsonb,
  alt_text         text NOT NULL DEFAULT '',
  version          integer NOT NULL DEFAULT 1,
  created_by_name  text NOT NULL DEFAULT '',
  updated_by_name  text NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS social_posts_date_idx ON social_posts (plan_date NULLS LAST, created_at);

CREATE TABLE IF NOT EXISTS social_variants (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  post_id          uuid NOT NULL REFERENCES social_posts(id) ON DELETE CASCADE,
  platform         text NOT NULL CHECK (platform IN ('linkedin', 'facebook', 'instagram', 'instagram_story', 'x', 'linkedin_jp', 'linkedin_carlos')),
  enabled          boolean NOT NULL DEFAULT true,
  body             text NOT NULL DEFAULT '',
  first_comment    text NOT NULL DEFAULT '',
  link             text NOT NULL DEFAULT '',
  media_mode       text NOT NULL DEFAULT 'designs' CHECK (media_mode IN ('designs', 'first', 'uploads', 'none')),
  media_ids        jsonb NOT NULL DEFAULT '[]'::jsonb,
  scheduled_at     timestamptz,
  publish_status   text NOT NULL DEFAULT 'draft'
                     CHECK (publish_status IN ('draft', 'queued', 'posting', 'posted', 'failed', 'manual')),
  external_id      text NOT NULL DEFAULT '',
  external_url     text NOT NULL DEFAULT '',
  error            text NOT NULL DEFAULT '',
  posted_at        timestamptz,
  UNIQUE (post_id, platform)
);
CREATE INDEX IF NOT EXISTS social_variants_due_idx ON social_variants (scheduled_at) WHERE publish_status = 'queued';

CREATE TABLE IF NOT EXISTS social_assets (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  post_id          uuid REFERENCES social_posts(id) ON DELETE CASCADE,
  kind             text NOT NULL CHECK (kind IN ('design', 'image', 'video')),
  slide            integer NOT NULL DEFAULT 0,
  name             text NOT NULL DEFAULT '',
  layout           jsonb NOT NULL DEFAULT '{}'::jsonb,
  content_type     text NOT NULL DEFAULT '',
  data             bytea,
  bytes            integer NOT NULL DEFAULT 0,
  alt_text         text NOT NULL DEFAULT '',
  notes            text NOT NULL DEFAULT '',
  added_by_name    text NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS social_assets_post_idx ON social_assets (post_id, kind, slide);

CREATE TABLE IF NOT EXISTS social_renders (
  asset_id         uuid NOT NULL REFERENCES social_assets(id) ON DELETE CASCADE,
  format           text NOT NULL CHECK (format IN ('square', 'portrait', 'story', 'landscape')),
  width            integer NOT NULL,
  height           integer NOT NULL,
  png              bytea NOT NULL,
  rendered_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (asset_id, format)
);

CREATE TABLE IF NOT EXISTS social_approvals (
  post_id          uuid NOT NULL REFERENCES social_posts(id) ON DELETE CASCADE,
  version          integer NOT NULL,
  approver_email   text NOT NULL,
  approver_name    text NOT NULL DEFAULT '',
  approved_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (post_id, version, approver_email)
);

CREATE TABLE IF NOT EXISTS social_log (
  id               bigserial PRIMARY KEY,
  at               timestamptz NOT NULL DEFAULT now(),
  post_id          uuid REFERENCES social_posts(id) ON DELETE CASCADE,
  actor            text NOT NULL DEFAULT '',
  action           text NOT NULL,
  detail           text NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS social_log_post_idx ON social_log (post_id, at DESC);

CREATE TABLE IF NOT EXISTS blog_posts (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  slug             text NOT NULL UNIQUE,
  title            text NOT NULL DEFAULT '',
  description      text NOT NULL DEFAULT '',
  body_md          text NOT NULL DEFAULT '',
  author           text NOT NULL DEFAULT 'jp',
  bucket           text NOT NULL DEFAULT 'lawsuit',
  related_url      text NOT NULL DEFAULT '',
  status           text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published')),
  published_at     timestamptz,
  updated_by_name  text NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS blog_posts_published_idx ON blog_posts (status, published_at DESC);

INSERT INTO schema_migrations (version) VALUES ('017_social_engine')
  ON CONFLICT (version) DO NOTHING;

COMMIT;
