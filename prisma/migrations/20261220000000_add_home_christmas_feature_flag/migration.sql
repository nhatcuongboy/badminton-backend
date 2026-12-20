-- Christmas decoration on the app's Home screen: falling snow over the header,
-- a Santa hat on the wordmark and a seasonal greeting. Seeded on because it
-- ships for the current season; switch it off after the holidays. Clients
-- without the key, or that fail to load flags, show the normal Home.
INSERT INTO "feature_flags" ("id", "key", "enabled", "description", "createdAt", "updatedAt")
VALUES (
  'cfeatureflag0homechristmas',
  'HOME_CHRISTMAS_EFFECT_ENABLED',
  true,
  'Christmas decoration on the app Home screen (snow, Santa hat on the wordmark, greeting). Turn off after the season.',
  CURRENT_TIMESTAMP,
  CURRENT_TIMESTAMP
)
ON CONFLICT ("key") DO NOTHING;
