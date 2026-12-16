-- Per-club switch for member activity badges ("Nhãn hoạt động"). On by
-- default so existing clubs keep the badges they already show.
ALTER TABLE "clubs" ADD COLUMN "showActivityBadges" BOOLEAN NOT NULL DEFAULT true;
