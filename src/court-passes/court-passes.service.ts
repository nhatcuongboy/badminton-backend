import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { CourtPassStatus, Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { distanceKm } from '../common/utils/geo.utils';
import { SPORT_SEARCH_TOKENS } from '../common/utils/sport.utils';
import { BrowseCourtPassesDto } from './dto/browse-court-passes.dto';
import { CreateCourtPassDto } from './dto/create-court-pass.dto';
import { UpdateCourtPassDto } from './dto/update-court-pass.dto';
import {
  COURT_PASS_INCLUDE,
  MAX_ACTIVE_COURT_PASSES_PER_USER,
  buildCourtPassSearchTerms,
  buildCourtPassSlug,
  normalizeVietnamPhone,
  vietnamDayStart,
  vietnamNextDayStart,
} from './court-pass.helpers';

const HOUR_MS = 60 * 60 * 1000;
/** A single booking longer than this is almost certainly a typo. */
const MAX_DURATION_MS = 12 * HOUR_MS;
/** Passes are short-notice by nature; far-future posts are noise. */
const MAX_LEAD_MS = 60 * 24 * HOUR_MS;

type CourtPassWithRelations = Prisma.CourtPassGetPayload<{
  include: typeof COURT_PASS_INCLUDE;
}>;

interface Viewer {
  userId: string;
  role: string;
}

@Injectable()
export class CourtPassesService {
  constructor(private readonly prisma: PrismaService) {}

  async browse(query: BrowseCourtPassesDto) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 12;
    const skip = (page - 1) * limit;
    const where: Prisma.CourtPassWhereInput = {
      AND: this.browseFilters(query),
    };
    const distanceSort =
      query.sortBy === 'distance' &&
      query.lat !== undefined &&
      query.lng !== undefined;
    const orderBy: Prisma.CourtPassOrderByWithRelationInput[] =
      query.sortBy === 'newest'
        ? [{ createdAt: 'desc' }]
        : [{ startTime: 'asc' }, { createdAt: 'desc' }];

    const [items, total] = await Promise.all([
      this.prisma.courtPass.findMany({
        where,
        include: COURT_PASS_INCLUDE,
        orderBy,
        // Distance is ranked in memory; the live set is small because every
        // row expires within hours or days of being posted.
        ...(distanceSort ? {} : { skip, take: limit }),
      }),
      this.prisma.courtPass.count({ where }),
    ]);

    const withDistance = items.map((item) => ({
      ...item,
      distance: this.distance(query.lat, query.lng, item),
    }));
    if (distanceSort) {
      withDistance.sort(
        (a, b) =>
          (a.distance ?? Number.MAX_VALUE) - (b.distance ?? Number.MAX_VALUE) ||
          a.startTime.getTime() - b.startTime.getTime()
      );
    }
    return {
      items: distanceSort
        ? withDistance.slice(skip, skip + limit)
        : withDistance,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    };
  }

  private browseFilters(query: BrowseCourtPassesDto) {
    // Browse only lists what someone can still take: open and not yet over.
    const and: Prisma.CourtPassWhereInput[] = [
      { status: CourtPassStatus.ACTIVE },
      { endTime: { gt: new Date() } },
    ];
    if (query.source === 'community') and.push({ isCrawled: false });
    if (query.source === 'facebook') and.push({ isCrawled: true });
    if (query.sportType) and.push({ sportType: query.sportType });
    if (query.search?.trim()) {
      const term = buildCourtPassSearchTerms([query.search]);
      and.push({
        OR: [
          { searchTerms: { contains: term, mode: 'insensitive' } },
          { note: { contains: query.search.trim(), mode: 'insensitive' } },
        ],
      });
    }
    if (query.city) {
      and.push({
        OR: [
          { venue: { city: { contains: query.city, mode: 'insensitive' } } },
          { venue: { newCity: { contains: query.city, mode: 'insensitive' } } },
          { customLocationCity: { contains: query.city, mode: 'insensitive' } },
        ],
      });
    }
    const districts = (query.district ?? '')
      .split(',')
      .map((value) => value.trim())
      .filter(Boolean);
    if (districts.length) {
      and.push({
        OR: districts.flatMap((district) => [
          { venue: { district: { contains: district, mode: 'insensitive' } } },
          {
            venue: { newDistrict: { contains: district, mode: 'insensitive' } },
          },
          {
            customLocationDistrict: { contains: district, mode: 'insensitive' },
          },
        ]),
      });
    }
    if (query.dateFrom || query.dateTo) {
      and.push({
        startTime: {
          ...(query.dateFrom ? { gte: vietnamDayStart(query.dateFrom) } : {}),
          ...(query.dateTo ? { lt: vietnamNextDayStart(query.dateTo) } : {}),
        },
      });
    }
    // A negotiable price (null) cannot be shown to be under the cap.
    if (query.maxPrice !== undefined) {
      and.push({ price: { lte: query.maxPrice } });
    }
    return and;
  }

  /** The viewer's own posts, newest first; the app splits live from past. */
  async mine(userId: string) {
    return this.prisma.courtPass.findMany({
      where: { ownerId: userId },
      include: COURT_PASS_INCLUDE,
      orderBy: [{ startTime: 'desc' }],
      take: 200,
    });
  }

  async findOne(identifier: string, viewer?: Viewer) {
    const item = await this.prisma.courtPass.findFirst({
      where: { OR: [{ id: identifier }, { slug: identifier }] },
      include: COURT_PASS_INCLUDE,
    });
    if (!item) throw new NotFoundException('Court pass not found');
    // A cancelled post stays reachable only for whoever can act on it.
    if (
      item.status === CourtPassStatus.CANCELLED &&
      !this.canManage(item, viewer)
    ) {
      throw new NotFoundException('Court pass not found');
    }
    return item;
  }

  async create(dto: CreateCourtPassDto, userId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { name: true },
    });
    if (!user) throw new NotFoundException('User not found');

    const { startTime, endTime } = this.validateTimes(
      dto.startTime,
      dto.endTime
    );
    await this.assertUnderActiveLimit(userId);
    const location = await this.locationData(dto);
    if (!location) {
      throw new BadRequestException('A venue or custom location is required');
    }
    const contactPhone = this.validatePhone(dto.contactPhone);
    const contactName = dto.contactName?.trim() || user.name;
    this.validateImages(dto.images, dto.imagePublicIds);

    return this.prisma.courtPass.create({
      data: {
        slug: buildCourtPassSlug(location.placeName),
        ownerId: userId,
        sportType: dto.sportType,
        ...location.values,
        startTime,
        endTime,
        courtCount: dto.courtCount ?? 1,
        courtNames: dto.courtNames?.trim() || null,
        price: dto.price ?? null,
        originalPrice: dto.originalPrice ?? null,
        note: dto.note?.trim() || null,
        images: dto.images ?? [],
        imagePublicIds: dto.imagePublicIds ?? [],
        contactName,
        contactPhone,
        zaloUrl: dto.zaloUrl?.trim() || null,
        searchTerms: buildCourtPassSearchTerms([
          location.searchText,
          dto.courtNames ?? null,
          contactName,
          SPORT_SEARCH_TOKENS[dto.sportType],
        ]),
      },
      include: COURT_PASS_INCLUDE,
    });
  }

  async update(id: string, dto: UpdateCourtPassDto, viewer: Viewer) {
    const current = await this.prisma.courtPass.findUnique({
      where: { id },
      include: COURT_PASS_INCLUDE,
    });
    if (!current) throw new NotFoundException('Court pass not found');
    if (current.isCrawled) {
      // Imported posts mirror Facebook; editing them here would make the
      // copy disagree with the source it links to.
      throw new ForbiddenException('Imported posts cannot be edited');
    }
    this.assertCanManage(current, viewer);

    const times =
      dto.startTime !== undefined || dto.endTime !== undefined
        ? this.validateTimes(
            dto.startTime ?? current.startTime.toISOString(),
            dto.endTime ?? current.endTime.toISOString(),
            current.startTime
          )
        : undefined;
    const locationChanged =
      dto.venueId !== undefined || dto.customLocation !== undefined;
    const location = locationChanged ? await this.locationData(dto) : undefined;
    if (locationChanged && !location) {
      throw new BadRequestException('A venue or custom location is required');
    }
    this.validateImages(dto.images, dto.imagePublicIds);

    const sportType = dto.sportType ?? current.sportType;
    const contactName =
      dto.contactName !== undefined
        ? dto.contactName?.trim() || current.contactName
        : current.contactName;
    const courtNames =
      dto.courtNames !== undefined
        ? dto.courtNames?.trim() || null
        : current.courtNames;
    const searchText = location?.searchText ?? this.placeSearchText(current);

    return this.prisma.courtPass.update({
      where: { id },
      data: {
        ...(dto.sportType !== undefined ? { sportType } : {}),
        ...(location ? location.values : {}),
        ...(times ?? {}),
        ...(dto.courtCount !== undefined
          ? { courtCount: dto.courtCount ?? 1 }
          : {}),
        ...(dto.courtNames !== undefined ? { courtNames } : {}),
        ...(dto.price !== undefined ? { price: dto.price } : {}),
        ...(dto.originalPrice !== undefined
          ? { originalPrice: dto.originalPrice }
          : {}),
        ...(dto.note !== undefined ? { note: dto.note?.trim() || null } : {}),
        ...(dto.images !== undefined ? { images: dto.images } : {}),
        ...(dto.imagePublicIds !== undefined
          ? { imagePublicIds: dto.imagePublicIds }
          : {}),
        ...(dto.contactName !== undefined ? { contactName } : {}),
        ...(dto.contactPhone !== undefined
          ? { contactPhone: this.validatePhone(dto.contactPhone) }
          : {}),
        ...(dto.zaloUrl !== undefined
          ? { zaloUrl: dto.zaloUrl?.trim() || null }
          : {}),
        searchTerms: buildCourtPassSearchTerms([
          searchText,
          courtNames,
          contactName,
          SPORT_SEARCH_TOKENS[sportType],
        ]),
      },
      include: COURT_PASS_INCLUDE,
    });
  }

  async updateStatus(id: string, status: CourtPassStatus, viewer: Viewer) {
    const item = await this.prisma.courtPass.findUnique({ where: { id } });
    if (!item) throw new NotFoundException('Court pass not found');
    this.assertCanManage(item, viewer);
    if (item.status === status) {
      return this.findOne(id, viewer);
    }
    if (status === CourtPassStatus.ACTIVE) {
      if (item.endTime.getTime() <= Date.now()) {
        throw new BadRequestException('This court slot has already ended');
      }
      if (item.ownerId) await this.assertUnderActiveLimit(item.ownerId);
    }
    return this.prisma.courtPass.update({
      where: { id },
      data: {
        status,
        passedAt: status === CourtPassStatus.PASSED ? new Date() : null,
      },
      include: COURT_PASS_INCLUDE,
    });
  }

  async remove(id: string, viewer: Viewer) {
    const item = await this.prisma.courtPass.findUnique({ where: { id } });
    if (!item) throw new NotFoundException('Court pass not found');
    this.assertCanManage(item, viewer);
    await this.prisma.courtPass.delete({ where: { id } });
    return { message: 'Court pass deleted successfully' };
  }

  /** Owners manage their posts; crawled posts have no owner, so only ADMIN. */
  private canManage(
    item: { ownerId: string | null },
    viewer?: Viewer
  ): boolean {
    if (!viewer) return false;
    return (
      viewer.role === 'ADMIN' ||
      (item.ownerId !== null && item.ownerId === viewer.userId)
    );
  }

  private assertCanManage(item: { ownerId: string | null }, viewer: Viewer) {
    if (!this.canManage(item, viewer)) {
      throw new ForbiddenException('You can only manage your own court passes');
    }
  }

  private async assertUnderActiveLimit(userId: string) {
    const active = await this.prisma.courtPass.count({
      where: {
        ownerId: userId,
        status: CourtPassStatus.ACTIVE,
        endTime: { gt: new Date() },
      },
    });
    if (active >= MAX_ACTIVE_COURT_PASSES_PER_USER) {
      throw new BadRequestException(
        `You can have at most ${MAX_ACTIVE_COURT_PASSES_PER_USER} open court passes`
      );
    }
  }

  /**
   * `previousStart` lets an edit keep a slot that has already started (only
   * the end must still be ahead); a new post must not have ended either.
   */
  private validateTimes(start: string, end: string, previousStart?: Date) {
    const startTime = new Date(start);
    const endTime = new Date(end);
    if (Number.isNaN(startTime.getTime()) || Number.isNaN(endTime.getTime())) {
      throw new BadRequestException('Invalid start or end time');
    }
    const duration = endTime.getTime() - startTime.getTime();
    if (duration <= 0) {
      throw new BadRequestException('endTime must be after startTime');
    }
    if (duration > MAX_DURATION_MS) {
      throw new BadRequestException('A court pass can last at most 12 hours');
    }
    const now = Date.now();
    if (endTime.getTime() <= now) {
      throw new BadRequestException('This court slot has already ended');
    }
    if (
      startTime.getTime() - now > MAX_LEAD_MS &&
      startTime.getTime() !== previousStart?.getTime()
    ) {
      throw new BadRequestException(
        'A court pass can start at most 60 days ahead'
      );
    }
    return { startTime, endTime };
  }

  private validatePhone(raw: string) {
    const phone = normalizeVietnamPhone(raw);
    if (!phone) {
      throw new BadRequestException('contactPhone must be 10 digits');
    }
    return phone;
  }

  private validateImages(images?: string[], publicIds?: string[]) {
    if (images && publicIds && images.length !== publicIds.length) {
      throw new BadRequestException(
        'images and imagePublicIds must have the same length'
      );
    }
  }

  private async locationData(dto: {
    venueId?: string | null;
    customLocation?: CreateCourtPassDto['customLocation'];
  }) {
    if (dto.venueId && dto.customLocation) {
      throw new BadRequestException(
        'Choose a venue or custom location, not both'
      );
    }
    if (dto.venueId) {
      const venue = await this.prisma.venue.findUnique({
        where: { id: dto.venueId },
        select: { id: true, name: true, address: true },
      });
      if (!venue) throw new NotFoundException('Venue not found');
      return {
        placeName: venue.name,
        searchText: `${venue.name} ${venue.address}`,
        values: {
          venueId: venue.id,
          customLocationName: null,
          customLocationAddress: null,
          customLocationPlaceId: null,
          customLocationLat: null,
          customLocationLng: null,
          customLocationDistrict: null,
          customLocationCity: null,
        },
      };
    }
    if (dto.customLocation) {
      const place = dto.customLocation;
      return {
        placeName: place.name.trim(),
        searchText: `${place.name} ${place.address ?? ''} ${place.district ?? ''} ${place.city ?? ''}`,
        values: {
          venueId: null,
          customLocationName: place.name.trim(),
          customLocationAddress: place.address?.trim() || null,
          customLocationPlaceId: place.placeId?.trim() || null,
          customLocationLat: place.lat ?? null,
          customLocationLng: place.lng ?? null,
          customLocationDistrict: place.district?.trim() || null,
          customLocationCity: place.city?.trim() || null,
        },
      };
    }
    return undefined;
  }

  private placeSearchText(item: CourtPassWithRelations) {
    return item.venue
      ? `${item.venue.name} ${item.venue.address}`
      : `${item.customLocationName ?? ''} ${item.customLocationAddress ?? ''} ${item.customLocationDistrict ?? ''} ${item.customLocationCity ?? ''}`;
  }

  private distance(
    lat: number | undefined,
    lng: number | undefined,
    item: CourtPassWithRelations
  ) {
    const itemLat = item.venue?.lat ?? item.customLocationLat;
    const itemLng = item.venue?.lng ?? item.customLocationLng;
    if (lat === undefined || lng === undefined) return null;
    if (itemLat == null || itemLng == null) return null;
    return distanceKm(lat, lng, itemLat, itemLng);
  }
}
