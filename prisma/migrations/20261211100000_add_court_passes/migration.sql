-- "Pass sân" listings (court_passes). Additive: a new table, enum and
-- image category; no existing column changes, so installed app versions are
-- unaffected.
-- CreateEnum
CREATE TYPE "CourtPassStatus" AS ENUM ('ACTIVE', 'PASSED', 'CANCELLED');

-- AlterEnum
ALTER TYPE "ImageCategory" ADD VALUE 'COURT_PASS_IMAGE';

-- CreateTable
CREATE TABLE "court_passes" (
    "id" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "ownerId" TEXT,
    "sportType" "SportType" NOT NULL DEFAULT 'BADMINTON',
    "venueId" TEXT,
    "customLocationName" TEXT,
    "customLocationAddress" TEXT,
    "customLocationPlaceId" TEXT,
    "customLocationLat" DOUBLE PRECISION,
    "customLocationLng" DOUBLE PRECISION,
    "customLocationDistrict" TEXT,
    "customLocationCity" TEXT,
    "startTime" TIMESTAMP(3) NOT NULL,
    "endTime" TIMESTAMP(3) NOT NULL,
    "courtCount" INTEGER NOT NULL DEFAULT 1,
    "courtNames" TEXT,
    "price" INTEGER,
    "originalPrice" INTEGER,
    "note" TEXT,
    "images" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "imagePublicIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "contactName" TEXT,
    "contactPhone" TEXT,
    "zaloUrl" TEXT,
    "status" "CourtPassStatus" NOT NULL DEFAULT 'ACTIVE',
    "passedAt" TIMESTAMP(3),
    "searchTerms" TEXT,
    "isCrawled" BOOLEAN NOT NULL DEFAULT false,
    "externalUrl" TEXT,
    "crawlFingerprint" TEXT,
    "externalSource" TEXT,
    "externalAuthorName" TEXT,
    "externalAuthorUrl" TEXT,
    "externalAuthorAvatar" TEXT,
    "externalGroupUrl" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "court_passes_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "court_passes_slug_key" ON "court_passes"("slug");

-- CreateIndex
CREATE UNIQUE INDEX "court_passes_externalUrl_key" ON "court_passes"("externalUrl");

-- CreateIndex
CREATE UNIQUE INDEX "court_passes_crawlFingerprint_key" ON "court_passes"("crawlFingerprint");

-- CreateIndex
CREATE INDEX "court_passes_status_endTime_idx" ON "court_passes"("status", "endTime");

-- CreateIndex
CREATE INDEX "court_passes_startTime_idx" ON "court_passes"("startTime");

-- CreateIndex
CREATE INDEX "court_passes_isCrawled_idx" ON "court_passes"("isCrawled");

-- CreateIndex
CREATE INDEX "court_passes_venueId_idx" ON "court_passes"("venueId");

-- CreateIndex
CREATE INDEX "court_passes_ownerId_idx" ON "court_passes"("ownerId");

-- AddForeignKey
ALTER TABLE "court_passes" ADD CONSTRAINT "court_passes_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "court_passes" ADD CONSTRAINT "court_passes_venueId_fkey" FOREIGN KEY ("venueId") REFERENCES "venues"("id") ON DELETE SET NULL ON UPDATE CASCADE;

