-- Replaces the NEWSFEED_SESSION_CREATED_ENABLED env var: whether creating a
-- session auto-posts a SESSION_CREATED activity to Bảng tin. Off by default,
-- matching the env var's default; backend-only, so hidden from clients.
INSERT INTO "feature_flags" (
  "id",
  "key",
  "enabled",
  "clientVisible",
  "description",
  "createdAt",
  "updatedAt"
)
VALUES (
  'cfeatureflag0newsfeedsess01',
  'NEWSFEED_SESSION_CREATED_ENABLED',
  false,
  false,
  'Auto-posts a SESSION_CREATED activity to Bảng tin when a host creates a session (crawled and internal sessions never post).',
  CURRENT_TIMESTAMP,
  CURRENT_TIMESTAMP
)
ON CONFLICT ("key") DO NOTHING;
