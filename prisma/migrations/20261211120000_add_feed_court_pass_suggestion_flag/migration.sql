-- Kill switch for the app's "Pass sân gần bạn" rail in Bảng tin. On by
-- default, unlike the other three feed rails: it reads only the public
-- GET /court-passes, which is already deployed, so there is no new backend
-- to wait for. Turn it off here if the rail misbehaves.
INSERT INTO "feature_flags" ("id", "key", "enabled", "description", "createdAt", "updatedAt")
VALUES
  (
    'cfeatureflag0feedsuggcp01',
    'FEED_SUGGEST_COURT_PASSES_ENABLED',
    true,
    'Shows the "Pass sân gần bạn" rail in the app''s Bảng tin (GET /court-passes?sortBy=distance|soonest&city=<preferred city>).',
    CURRENT_TIMESTAMP,
    CURRENT_TIMESTAMP
  )
ON CONFLICT ("key") DO NOTHING;
