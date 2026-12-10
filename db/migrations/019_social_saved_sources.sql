-- Accessrank — saved sources for social posts
--
-- social_settings: small team-wide values for the posting engine, one row per key. The first is
-- 'saved_sources': the standard source lines (one string each) that the post builder's
-- "Add saved sources" button copies into a post's Sources, ready for its first comment.
CREATE TABLE IF NOT EXISTS social_settings (
  key          text PRIMARY KEY,
  value        jsonb NOT NULL,
  updated_by   text NOT NULL DEFAULT '',
  updated_at   timestamptz NOT NULL DEFAULT now()
);

INSERT INTO social_settings (key, value, updated_by) VALUES ('saved_sources', '[
  "Lawsuit totals, online stores and company size: UsableNet 2026 midyear data (about 6,000 website and app lawsuits projected for 2026; nearly 4 in 5 against online stores; about 2 in 3 against companies under $50 million in revenue), summarized by Clym in Stacker: https://stacker.com/stories/small-business/website-accessibility-lawsuits-are-rising-and-smaller-businesses-are",
  "Most websites fail basic accessibility checks: WebAIM Million 2026 (about 96 of every 100 top home pages had detectable WCAG failures): https://webaim.org/projects/million/"
]'::jsonb, 'Accessrank team') ON CONFLICT (key) DO NOTHING;
