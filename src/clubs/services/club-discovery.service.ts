import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { BrowseClubsDto } from '../dto';
import {
  Prisma,
  MemberStatus,
  JoinRequestStatus,
  ClubJoinPolicy,
  ClubStatus,
  ClubOperationalStatus,
  FavoriteType,
} from '@prisma/client';
import { removeVietnameseTones } from '../../common/utils/string.utils';
import { FavoritesService } from '../../favorites/favorites.service';
import { ClubActivityPeriodValue } from '../dto/browse-clubs.dto';
import { UserRecommendationContextService } from '../../recommendations/user-recommendation-context.service';
import { sortByRecommendation } from '../../recommendations/recommendation.utils';
import {
  buildFriendPreviews,
  FriendPreview,
  idsWithFriends,
} from '../../recommendations/friend-preview.util';
import { scoreClubSearchRelevance } from '../utils/club-search-relevance';
import {
  ScorableClub,
  scoreClub,
} from '../../recommendations/scorers/club.scorer';
import { distanceKm } from '../../common/utils/geo.utils';
import { ClubAccessService } from './club-access.service';

/** Clubs considered by `sortBy=recommended`, most active first. */
const RECOMMENDATION_CANDIDATES = 300;
const RECENT_ACTIVITY_DAYS = 30;

// Club schedules store "HH:mm" strings; lexicographic compare == chronological
// because they're zero-padded 24h. "Evening" runs to end-of-day — clubs have
// no separate "night" bucket, unlike sessions' four-way time-range filter.
const CLUB_PERIOD_WINDOWS: Record<
  ClubActivityPeriodValue,
  { start: string; end: string }
> = {
  morning: { start: '05:00', end: '12:00' },
  afternoon: { start: '12:00', end: '18:00' },
  evening: { start: '18:00', end: '23:59' },
};

/** Public club browsing, including distance and recommended ranking. */
@Injectable()
export class ClubDiscoveryService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly favoritesService: FavoritesService,
    private readonly recommendationContext: UserRecommendationContextService,
    private readonly clubAccess: ClubAccessService
  ) {}

  /**
   * Browse public clubs with search and pagination
   */
  async browsePublicClubs(query: BrowseClubsDto, userId?: string) {
    const {
      search,
      location,
      city,
      district,
      venueId,
      lat,
      lng,
      sortBy = 'sessionCount',
      sortOrder = 'desc',
      page = 1,
      limit = 10,
      favoriteOnly,
      joinableOnly,
      levels,
      activeDays,
      activePeriods,
    } = query;
    const skip = (page - 1) * limit;
    // "Gợi ý cho bạn": same filters, ranked per viewer. Anonymous viewers
    // fall back to the default most-active order.
    const isRecommended = sortBy === 'recommended' && !!userId;
    const isDistanceSort =
      sortBy === 'distance' && lat !== undefined && lng !== undefined;
    // "Phù hợp nhất": only meaningful with a keyword, otherwise it is the
    // default most-active order.
    const isRelevanceSort = sortBy === 'relevance' && !!search?.trim();
    const rankInMemory = isRecommended || isDistanceSort || isRelevanceSort;

    let favoriteIds: string[] | undefined;
    if (favoriteOnly) {
      favoriteIds = userId
        ? await this.favoritesService.getFavoritedTargetIds(
            userId,
            FavoriteType.CLUB
          )
        : [];
      if (favoriteIds.length === 0) {
        return { items: [], total: 0, page, limit, totalPages: 0 };
      }
    }

    const andConditions: Prisma.ClubWhereInput[] = [
      { isPublic: true },
      { status: ClubStatus.APPROVED },
      { operationalStatus: ClubOperationalStatus.ACTIVE },
    ];

    if (favoriteIds) {
      andConditions.push({ id: { in: favoriteIds } });
    }

    if (joinableOnly) {
      andConditions.push({
        joinPolicy: { not: ClubJoinPolicy.INVITATION_ONLY },
      });
    }

    if (search) {
      andConditions.push({
        OR: [
          {
            searchTerms: {
              contains: removeVietnameseTones(search).toLowerCase(),
              mode: 'insensitive',
            },
          },
          { name: { contains: search, mode: 'insensitive' } },
          { description: { contains: search, mode: 'insensitive' } },
        ],
      });
    }

    if (location) {
      andConditions.push({
        location: { contains: location, mode: 'insensitive' },
      });
    }

    if (venueId) {
      const venue = await this.prisma.venue.findUnique({
        where: { id: venueId },
        select: { name: true },
      });
      // Schedules only reference a venue by its display name in `notes`, so
      // an unknown id can only match through `defaultVenueId`.
      andConditions.push({
        OR: [
          { defaultVenueId: venueId },
          ...(venue
            ? [
                {
                  schedules: {
                    some: { isActive: true, notes: venue.name },
                  },
                },
              ]
            : []),
        ],
      });
    }

    if (city) {
      andConditions.push({
        defaultVenue: { city: { contains: city, mode: 'insensitive' } },
      });
    }

    if (district) {
      // The app sends comma-separated wards (multi-select area picker); a
      // single web value is just a one-element list. `contains`, not
      // `equals`, mirrors sessions/classes' district matching.
      const districtList = district
        .split(',')
        .map((d) => d.trim())
        .filter(Boolean);
      if (districtList.length > 0) {
        andConditions.push({
          OR: districtList.map((d) => ({
            OR: [
              {
                defaultVenue: {
                  district: { contains: d, mode: 'insensitive' },
                },
              },
              {
                defaultVenue: {
                  newDistrict: { contains: d, mode: 'insensitive' },
                },
              },
            ],
          })),
        });
      }
    }

    if (levels && levels.length > 0) {
      // An empty `requiredLevels` means "open to all levels" (see
      // prisma/models/club.prisma), so it should still surface under any level filter —
      // diverges from sessions/classes, which use a bare `hasSome`.
      andConditions.push({
        OR: [
          { requiredLevels: { hasSome: levels } },
          { requiredLevels: { isEmpty: true } },
        ],
      });
    }

    if (
      (activeDays && activeDays.length > 0) ||
      (activePeriods && activePeriods.length > 0)
    ) {
      const scheduleWhere: Prisma.ClubScheduleWhereInput = {
        isActive: true,
      };
      if (activeDays && activeDays.length > 0) {
        scheduleWhere.dayOfWeek = { in: activeDays };
      }
      if (activePeriods && activePeriods.length > 0) {
        // Overlap, not containment: a club active 17:00–19:00 should match
        // both "Chiều" and "Tối" — the club genuinely runs during part of
        // each window, whereas `classes` (which containment-matches a
        // single lesson) would hide it from both.
        scheduleWhere.OR = activePeriods.map((period) => {
          const window = CLUB_PERIOD_WINDOWS[period];
          return {
            startTime: { lt: window.end },
            endTime: { gt: window.start },
          };
        });
      }
      andConditions.push({ schedules: { some: scheduleWhere } });
    }

    if (isRecommended) {
      // Never suggest a club the viewer hosts, belongs to or asked to join.
      andConditions.push(
        { hostId: { not: userId } },
        { members: { none: { userId } } },
        {
          joinRequests: {
            none: { userId, status: JoinRequestStatus.PENDING },
          },
        }
      );
    }

    const where: Prisma.ClubWhereInput = { AND: andConditions };

    const [clubs, total] = await Promise.all([
      this.prisma.club.findMany({
        where,
        // Distance and recommendation rank after fetching, so pagination
        // applies only once the candidates are ordered.
        skip: rankInMemory ? undefined : skip,
        take: rankInMemory
          ? isRecommended
            ? RECOMMENDATION_CANDIDATES
            : undefined
          : limit,
        // Relevance keeps this order as its tie-break, so it still needs one.
        orderBy: isDistanceSort
          ? undefined
          : [{ sessionCount: 'desc' }, { createdAt: 'desc' }],
        include: {
          host: {
            select: {
              id: true,
              name: true,
              image: true,
            },
          },
          schedules: {
            orderBy: { dayOfWeek: 'asc' },
            where: { isActive: true },
          },
          defaultVenue: {
            select: {
              id: true,
              name: true,
              address: true,
              lat: true,
              lng: true,
              district: true,
              city: true,
              newAddress: true,
              newDistrict: true,
              newCity: true,
            },
          },
          _count: {
            select: {
              members: {
                where: { status: MemberStatus.ACTIVE },
              },
            },
          },
        },
      }),
      this.prisma.club.count({ where }),
    ]);

    const guestProfileCounts =
      await this.clubAccess.getActiveGuestProfileCounts(
        clubs.map((club) => club.id)
      );
    const recommended = isRecommended
      ? await this.recommendClubs(clubs, userId, lat, lng)
      : null;
    const recommendations = recommended?.scores;

    // Post-fetch: distance calculation
    let result = clubs.map((club) => ({
      id: club.id,
      slug: club.slug ?? undefined,
      name: club.name,
      description: club.description,
      color: club.color,
      image: club.image,
      images: club.images,
      logo: club.logo,
      location: club.location,
      joinPolicy: club.joinPolicy,
      maxMembers: club.maxMembers,
      memberCount: club._count.members + (guestProfileCounts.get(club.id) ?? 0),
      sessionCount: club.sessionCount,
      averageRating: club.averageRating,
      reviewCount: club.reviewCount,
      host: club.host,
      schedules: club.schedules,
      defaultVenue: club.defaultVenue,
      createdAt: club.createdAt,
      recommendation: recommendations?.get(club.id),
      distance:
        lat !== undefined &&
        lng !== undefined &&
        club.defaultVenue?.lat &&
        club.defaultVenue?.lng
          ? distanceKm(lat, lng, club.defaultVenue.lat, club.defaultVenue.lng)
          : null,
    }));

    // Sort by distance if requested
    if (isDistanceSort) {
      result.sort((a, b) => {
        if (a.distance === null && b.distance === null) {
          return a.name.localeCompare(b.name) || a.id.localeCompare(b.id);
        }
        if (a.distance === null) return 1;
        if (b.distance === null) return -1;
        const distanceDifference =
          sortOrder === 'asc'
            ? a.distance - b.distance
            : b.distance - a.distance;
        if (distanceDifference !== 0) return distanceDifference;
        return a.name.localeCompare(b.name) || a.id.localeCompare(b.id);
      });
      result = result.slice(skip, skip + limit);
    } else if (isRelevanceSort) {
      // Array.sort is stable, so equal scores keep the most-active-first
      // order the query returned.
      const scores = new Map(
        result.map((club) => [
          club.id,
          scoreClubSearchRelevance(club.name, search!),
        ])
      );
      result = result
        .sort((a, b) => scores.get(b.id)! - scores.get(a.id)!)
        .slice(skip, skip + limit);
    } else if (isRecommended) {
      result = sortByRecommendation(
        result.map((club) => ({
          ...club,
          recommendation: club.recommendation!,
        }))
      ).slice(skip, skip + limit);
    }

    // "{n} người từng chơi cùng bạn" on the app's feed cards. Fetched for the
    // served page only, so the preview never costs more than one query.
    const friendPreviews = recommended
      ? await this.loadFriendPreviews(
          result.map((club) => club.id),
          recommended.friendIds,
          recommended.friendCounts
        )
      : null;

    const favoriteSet = favoriteOnly
      ? new Set(result.map((c) => c.id))
      : userId
        ? await this.favoritesService.isFavoritedMap(
            userId,
            FavoriteType.CLUB,
            result.map((c) => c.id)
          )
        : new Set<string>();

    // Recommendation only ranks a capped candidate set; report that size so
    // pagination never promises pages it cannot serve.
    const reportedTotal = isRecommended ? clubs.length : total;
    return {
      items: result.map((c) => ({
        ...c,
        isFavorite: favoriteSet.has(c.id),
        ...(friendPreviews
          ? { friendPreview: friendPreviews.get(c.id) ?? null }
          : {}),
      })),
      total: reportedTotal,
      page,
      limit,
      totalPages: Math.ceil(reportedTotal / limit),
    };
  }

  /** Scores [clubs] for [userId]; see `recommendations/scorers/club.scorer`. */
  private async recommendClubs(
    clubs: (ScorableClub & { id: string })[],
    userId: string,
    lat: number | undefined,
    lng: number | undefined
  ) {
    const clubIds = clubs.map((club) => club.id);
    const ctx = await this.recommendationContext.build(userId, { lat, lng });
    const since = new Date(
      Date.now() - RECENT_ACTIVITY_DAYS * 24 * 60 * 60 * 1000
    );
    // Empty `in` lists match nothing, so these stay correct (and cheap) for
    // a viewer without friends or an empty candidate set.
    const [friendRows, recentRows] = await Promise.all([
      this.prisma.clubMember.groupBy({
        by: ['clubId'],
        where: {
          clubId: { in: clubIds },
          userId: { in: [...ctx.friendIds] },
          status: MemberStatus.ACTIVE,
        },
        _count: { _all: true },
      }),
      this.prisma.session.groupBy({
        by: ['clubId'],
        where: {
          clubId: { in: clubIds },
          OR: [
            { startTime: { gte: since } },
            { startTime: null, scheduledStartTime: { gte: since } },
          ],
        },
        _count: { _all: true },
      }),
    ]);
    const friends = new Map<string, number>();
    for (const row of friendRows) friends.set(row.clubId, row._count._all);
    const recent = new Map<string, number>();
    for (const row of recentRows) {
      if (row.clubId) recent.set(row.clubId, row._count._all);
    }
    const maxRecentSessions = Math.max(0, ...recent.values());
    const scores = new Map(
      clubs.map((club) => [
        club.id,
        scoreClub(club, ctx, {
          friendMembers: friends.get(club.id) ?? 0,
          recentSessions: recent.get(club.id) ?? 0,
          maxRecentSessions,
        }),
      ])
    );
    return { scores, friendIds: ctx.friendIds, friendCounts: friends };
  }

  /** See `recommendations/friend-preview.util`. One query per page. */
  private async loadFriendPreviews(
    clubIds: string[],
    friendIds: ReadonlySet<string>,
    friendCounts: Map<string, number>
  ) {
    const withFriends = idsWithFriends(clubIds, friendCounts);
    if (withFriends.length === 0) return new Map<string, FriendPreview>();
    const rows = await this.prisma.clubMember.findMany({
      where: {
        clubId: { in: withFriends },
        userId: { in: [...friendIds] },
        status: MemberStatus.ACTIVE,
      },
      orderBy: { createdAt: 'desc' },
      select: {
        clubId: true,
        user: { select: { id: true, name: true, image: true } },
      },
    });
    return buildFriendPreviews(
      rows.map((row) => ({ itemId: row.clubId, user: row.user })),
      friendCounts
    );
  }
}
