-- Approvers can deny a social post: it stays on record, off the schedule, until someone reopens it.
BEGIN;
ALTER TABLE social_posts DROP CONSTRAINT IF EXISTS social_posts_status_check;
ALTER TABLE social_posts ADD CONSTRAINT social_posts_status_check
  CHECK (status IN ('idea', 'draft', 'review', 'approved', 'scheduled', 'published', 'held', 'denied'));
INSERT INTO schema_migrations (version) VALUES ('029_social_denied')
  ON CONFLICT (version) DO NOTHING;
COMMIT;
