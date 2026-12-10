-- Accessrank — approval override for social posts
--
-- An approver named in SOCIAL_OVERRIDERS (by default JP and Carlos) can approve a post on their
-- own, without the second approval. The approval row records that it was an override, so the
-- activity list and the approval panel show it plainly. Like any approval, it covers one version
-- only: an edit afterwards clears it.
ALTER TABLE social_approvals ADD COLUMN IF NOT EXISTS override boolean NOT NULL DEFAULT false;
