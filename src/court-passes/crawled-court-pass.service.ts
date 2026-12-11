import { Injectable } from '@nestjs/common';
import { Prisma, SportType } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import {
  DEFAULT_SPORT_TYPE,
  SPORT_SEARCH_TOKENS,
  normalizeSportType,
  resolveVenueSportTypes,
} from '../common/utils/sport.utils';
import {
  COURT_PASS_INCLUDE,
  buildCourtPassSearchTerms,
  buildCourtPassSlug,
  normalizeVietnamPhone,
} from './court-pass.helpers';
import {
  CrawledCourtPassMeta,
  ExtractedCourtPassDto,
} from './dto/extracted-court-pass.dto';

/** Fallback slot length when a post gives a start but no end. */
const DEFAULT_DURATION_MS = 2 * 60 * 60 * 1000;

/**
 * Stores "pass sân" posts imported from public Facebook groups.
 *
 * Not wired to a crawler yet: the Apify webhook still routes every post
 * through session extraction, which drops court-rental posts. When the crawl
 * lands it calls {@link createCrawledCourtPass} for posts classified as a
 * court pass. The contract mirrors `CrawledSessionService`: dedup by the
 * permalink and by an author + text fingerprint, both unique columns, so a
 * repeat or concurrent ingest is a no-op that returns null.
 */
@Injectable()
export class CrawledCourtPassService {
  constructor(private readonly prisma: PrismaService) {}

  async createCrawledCourtPass(
    extracted: ExtractedCourtPassDto,
    externalUrl: string,
    externalSource?: string,
    meta?: CrawledCourtPassMeta
  ) {
    const existing = await this.prisma.courtPass.findFirst({
      where: {
        OR: [
          { externalUrl },
          ...(meta?.crawlFingerprint
            ? [{ crawlFingerprint: meta.crawlFingerprint }]
            : []),
        ],
      },
      select: { id: true },
    });
    if (existing) return null;

    const startTime = new Date(extracted.startTime);
    if (Number.isNaN(startTime.getTime())) return null;
    const parsedEnd = extracted.endTime ? new Date(extracted.endTime) : null;
    const endTime =
      parsedEnd && parsedEnd.getTime() > startTime.getTime()
        ? parsedEnd
        : new Date(startTime.getTime() + DEFAULT_DURATION_MS);
    // A post about a slot that is already over is not worth storing.
    if (endTime.getTime() <= Date.now()) return null;

    const venue = await this.verifiedVenue(extracted);
    const sportType: SportType = extracted.sportType
      ? normalizeSportType(extracted.sportType)
      : (venue?.sportType ?? DEFAULT_SPORT_TYPE);
    const placeName = venue?.name || extracted.venue?.name?.trim() || null;

    try {
      return await this.prisma.courtPass.create({
        data: {
          slug: buildCourtPassSlug(placeName),
          ownerId: null,
          sportType,
          venueId: venue?.id ?? null,
          customLocationName: venue ? null : placeName,
          customLocationAddress: venue
            ? null
            : extracted.venue?.address?.trim() || null,
          customLocationDistrict: venue
            ? null
            : extracted.venue?.district?.trim() || null,
          customLocationCity: venue
            ? null
            : extracted.venue?.city?.trim() || null,
          startTime,
          endTime,
          courtCount: Math.max(1, extracted.courtCount ?? 1),
          courtNames: extracted.courtNames?.trim() || null,
          price: this.money(extracted.price),
          originalPrice: this.money(extracted.originalPrice),
          note: extracted.note?.trim() || null,
          images: meta?.images ?? [],
          contactName: meta?.authorName || extracted.contactName || null,
          contactPhone: extracted.contactPhone
            ? normalizeVietnamPhone(extracted.contactPhone)
            : null,
          isCrawled: true,
          externalUrl,
          crawlFingerprint: meta?.crawlFingerprint,
          externalSource,
          externalAuthorName: meta?.authorName,
          externalAuthorUrl: meta?.authorUrl,
          externalAuthorAvatar: meta?.authorAvatar,
          externalGroupUrl: meta?.groupUrl,
          searchTerms: buildCourtPassSearchTerms([
            placeName,
            extracted.venue?.address ?? null,
            extracted.venue?.district ?? null,
            extracted.courtNames ?? null,
            meta?.authorName ?? null,
            SPORT_SEARCH_TOKENS[sportType],
          ]),
        },
        include: COURT_PASS_INCLUDE,
      });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        return null;
      }
      throw error;
    }
  }

  /**
   * Re-check the venue the extractor matched: it may have been merged or
   * removed since, and a stale id would fail the foreign key instead of
   * degrading to a free-form place.
   */
  private async verifiedVenue(extracted: ExtractedCourtPassDto) {
    const id = extracted.venueId?.trim();
    if (!id) return null;
    const venue = await this.prisma.venue.findUnique({
      where: { id },
      select: { id: true, name: true, sportType: true, sportTypes: true },
    });
    if (!venue?.name?.trim()) return null;
    const wanted = extracted.sportType
      ? normalizeSportType(extracted.sportType)
      : null;
    return {
      id: venue.id,
      name: venue.name.trim(),
      sportType:
        wanted && resolveVenueSportTypes(venue).includes(wanted)
          ? wanted
          : venue.sportType,
    };
  }

  private money(value?: number | null) {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0
      ? Math.round(value)
      : null;
  }
}
