import {
  Injectable,
  NotFoundException,
  BadRequestException,
  HttpException,
  ForbiddenException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { liveWaitTime } from '../common/wait-time.utils';
import { CreateSessionDto } from './dto/create-session.dto';
import { UpdateSessionDto } from './dto/update-session.dto';
import { CourtDirection, SessionStatus } from '@prisma/client';
import { VALID_LEVELS } from '../common/constants/level.constants';
import {
  SPORT_SEARCH_TOKENS,
  normalizeSportType,
} from '../common/utils/sport.utils';
import { SessionsGateway } from './sessions.gateway';
import { VENUE_PUBLIC_OMIT } from '../venues/venues.service';
import {
  generateSlug,
  removeVietnameseTones,
} from '../common/utils/string.utils';
import { ActivityFeedService } from '../activities/activity-feed.service';
import { FeatureFlagsService } from '../feature-flags/feature-flags.service';
import { SessionAccessService } from '../common/session-access/session-access.service';
import { SessionInputService } from './services/session-input.service';
import { SessionListingService } from './services/session-listing.service';
import { SessionDiscoveryService } from './services/session-discovery.service';
import { SessionSuggestionsService } from './services/session-suggestions.service';
import { SessionRecommendationsService } from './services/session-recommendations.service';
import { SessionLifecycleService } from './services/session-lifecycle.service';
import { SessionLiveService } from './services/session-live.service';
import { SessionQueueService } from './services/session-queue.service';
import { SessionMediaService } from './services/session-media.service';
import { SessionBulkService } from './services/session-bulk.service';
import { CrawledSessionService } from './services/crawled-session.service';

/**
 * Facade for session use cases. Core CRUD (findOne/create/update/remove)
 * lives here; everything else is delegated to focused services under
 * `./services/` so callers (controller, scheduler, webhooks) keep one entry
 * point and an unchanged API.
 */
import { SessionChangeNotifierService } from './services/session-change-notifier.service';
/** DB feature flag: auto-post a SESSION_CREATED activity on session create. */
export const NEWSFEED_SESSION_CREATED_FLAG = 'NEWSFEED_SESSION_CREATED_ENABLED';

@Injectable()
export class SessionsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly featureFlags: FeatureFlagsService,
    private readonly sessionsGateway: SessionsGateway,
    private readonly activityFeedService: ActivityFeedService,
    private readonly sessionAccess: SessionAccessService,
    private readonly sessionInput: SessionInputService,
    private readonly listing: SessionListingService,
    private readonly discovery: SessionDiscoveryService,
    private readonly suggestions: SessionSuggestionsService,
    private readonly recommendations: SessionRecommendationsService,
    private readonly lifecycle: SessionLifecycleService,
    private readonly live: SessionLiveService,
    private readonly queue: SessionQueueService,
    private readonly media: SessionMediaService,
    private readonly bulk: SessionBulkService,
    private readonly crawled: CrawledSessionService,
    private readonly changeNotifier: SessionChangeNotifierService
  ) {}

  async findOne(
    identifier: string,
    code?: string,
    user?: { userId: string; role?: string }
  ) {
    const session = await this.prisma.session.findFirst({
      where: {
        OR: [{ id: identifier }, { slug: identifier }],
      },
      include: {
        host: {
          select: {
            id: true,
            name: true,
            email: true,
            image: true,
          },
        },
        venue: { omit: VENUE_PUBLIC_OMIT },
        courts: {
          orderBy: {
            courtNumber: 'asc',
          },
          include: {
            currentPlayers: {
              select: {
                id: true,
                playerNumber: true,
                name: true,
                gender: true,
                level: true,
                levelDescription: true,
                desire: true,
                requireConfirmInfo: true,
                status: true,
                currentCourtId: true,
                courtPosition: true,
                updatedAt: true,
                isClubMember: true,
                clubId: true,
                club: {
                  select: {
                    id: true,
                    name: true,
                    color: true,
                  },
                },
              },
              orderBy: {
                courtPosition: 'asc',
              },
            },
            currentMatch: {
              include: {
                players: {
                  include: {
                    player: {
                      select: {
                        id: true,
                        playerNumber: true,
                        name: true,
                        courtPosition: true,
                      },
                    },
                  },
                  orderBy: {
                    position: 'asc',
                  },
                },
              },
            },
          },
        },
        players: {
          where: {
            registrationStatus: { in: ['APPROVED', 'PENDING'] },
          },
          orderBy: {
            playerNumber: 'asc',
          },
          select: {
            id: true,
            userId: true,
            playerNumber: true,
            name: true,
            gender: true,
            level: true,
            levelDescription: true,
            desire: true,
            currentWaitTime: true,
            totalWaitTime: true,
            waitingSince: true,
            matchesPlayed: true,
            status: true,
            currentCourtId: true,
            courtPosition: true,
            preFilledByHost: true,
            confirmedByPlayer: true,
            requireConfirmInfo: true,
            joinCode: true,
            registrationStatus: true,
            isClubMember: true,
            clubId: true,

            club: {
              select: {
                id: true,
                name: true,
                color: true,
              },
            },
            currentCourt: {
              select: {
                id: true,
                courtName: true,
                courtNumber: true,
              },
            },
            user: {
              select: {
                image: true,
              },
            },
          },
        },
        feeConfig: true,
        club: {
          select: {
            id: true,
            name: true,
            color: true,
            feeConfigs: {
              where: {
                month: new Date().getMonth() + 1,
                year: new Date().getFullYear(),
              },
              select: {
                maleFeePerSession: true,
                femaleFeePerSession: true,
              },
              take: 1,
            },
          },
        },
        _count: {
          select: {
            players: {
              where: { registrationStatus: 'APPROVED' as const } as const,
            },
            courts: true,
          },
        },
      },
    });

    if (!session) {
      throw new NotFoundException('Session not found');
    }

    if (session.isInternal) {
      const isHost =
        user &&
        (user.userId === session.hostId ||
          user.role === 'ADMIN' ||
          (await this.sessionAccess.isManager(session.id, user.userId)));
      const isParticipant =
        user &&
        session.players.some(
          (p) =>
            p.userId === user.userId &&
            (p.registrationStatus === 'APPROVED' ||
              p.registrationStatus === 'PENDING')
        );
      const hasValidCode = Boolean(
        code &&
        session.accessCode &&
        code.trim().toUpperCase() === session.accessCode.toUpperCase()
      );

      if (!isHost && !isParticipant && !hasValidCode) {
        throw new ForbiddenException({
          code: 'SESSION_ACCESS_CODE_REQUIRED',
          message: 'Kèo nội bộ yêu cầu mã truy cập hợp lệ',
        });
      }
    }

    // Process courts to add position information to currentPlayers
    const processedCourts = session.courts.map((court) => {
      let playersWithPosition = [...court.currentPlayers];

      // If court has an active match, get positions from MatchPlayer
      if (court.currentMatch && court.currentMatch.players.length > 0) {
        const matchPlayerPositions = court.currentMatch.players.reduce(
          (acc, mp) => {
            acc[mp.playerId] = mp.position;
            return acc;
          },
          {} as Record<string, number>
        );

        // Sort players by their match position
        playersWithPosition = court.currentPlayers
          .map((player) => ({
            ...player,
            position: matchPlayerPositions[player.id] ?? 0,
          }))
          .sort((a, b) => a.position - b.position);
      } else {
        // For READY courts (no active match), use stored courtPosition
        playersWithPosition = court.currentPlayers.map((player) => ({
          ...player,
          position: player.courtPosition ?? 0,
        }));
      }

      return {
        ...court,
        currentPlayers: playersWithPosition,
      };
    });

    const allPlayers = session.players.map((p) => ({
      ...p,
      // registrationStatus is already in the select
      // The stored counter only used to advance via a per-minute heartbeat
      // clients called while a page was open (see wait-time.utils.ts); derive
      // it from waitingSince instead so it's correct with no client polling.
      // Falls back to the stored value for rows predating that column.
      // Zero unless the session is IN_PROGRESS — see liveWaitTime.
      currentWaitTime: liveWaitTime(p, session.status),
    }));

    const approvedPlayers = allPlayers.filter(
      (p) => p.registrationStatus === 'APPROVED'
    );
    const pendingPlayers = allPlayers.filter(
      (p) => p.registrationStatus === 'PENDING'
    );

    return {
      ...session,
      players: approvedPlayers,
      pendingPlayers: pendingPlayers,
      courts: processedCourts,
      club: session.club
        ? {
            ...session.club,
            currentMonthFee: session.club.feeConfigs[0] || null,
            feeConfigs: undefined,
          }
        : session.club,
    };
  }

  async create(createSessionDto: CreateSessionDto, hostId: string) {
    const {
      name,
      numberOfCourts = 2,
      sessionDuration = 120,
      maxPlayersPerCourt = 8,
      requirePlayerInfo = true,
      allowGuestJoin = true,
      allowNewPlayers = true,
      registrationOpen = true,
      autoCheckIn = true,
      allowZaloContact = false,
      requiredLevels = [],
      startTime,
      endTime,
      description,
      hostName,
      hostPhone,
      clubId,
      courtColor,
      courts: courtsConfig,
      shuttlecock,
      coverPhoto,
      coverPhotoPublicId,
      images,
      imagePublicIds,
      referenceVideoUrl,
      defaultMatchType,
    } = createSessionDto;

    // Validate requiredLevels
    if (requiredLevels !== undefined && !Array.isArray(requiredLevels)) {
      throw new BadRequestException('requiredLevels must be an array');
    }

    const validLevels = VALID_LEVELS;
    const invalidLevels = requiredLevels?.filter(
      (level) => !validLevels.includes(level)
    );

    if (invalidLevels && invalidLevels.length > 0) {
      throw new BadRequestException(
        `Invalid level values: ${invalidLevels.join(', ')}. Valid levels are: ${validLevels.join(', ')}`
      );
    }
    const normalizedReferenceVideoUrl =
      this.sessionInput.normalizeReferenceVideoUrl(referenceVideoUrl);

    // Determine actual number of courts
    const finalNumberOfCourts =
      courtsConfig && Array.isArray(courtsConfig) && courtsConfig.length > 0
        ? courtsConfig.length
        : numberOfCourts;

    // Check if host exists
    const host = await this.prisma.user.findUnique({
      where: { id: hostId },
    });

    if (!host) {
      throw new NotFoundException('Host not found');
    }

    const resolvedLocation =
      await this.sessionInput.resolveSessionLocation(createSessionDto);
    const venueId = resolvedLocation.venueId;
    const finalLocation = resolvedLocation.location;

    const sportType = await this.sessionInput.resolveSessionSportType(
      venueId,
      createSessionDto.sportType
    );

    // Calculate scheduled times
    const scheduledStart = startTime ? new Date(startTime) : new Date();
    const scheduledEnd = endTime
      ? new Date(endTime)
      : new Date(scheduledStart.getTime() + sessionDuration * 60 * 1000);
    // Grace period: 30 minutes after scheduled end
    const gracePeriodEnd = new Date(scheduledEnd.getTime() + 30 * 60 * 1000);

    const isInternal = Boolean(createSessionDto.isInternal);
    let accessCode: string | null = null;
    if (isInternal) {
      accessCode =
        createSessionDto.accessCode?.trim().toUpperCase() ||
        (await this.sessionInput.generateUniqueSessionAccessCode());
    }

    // Create session
    const sessionSlug = `${generateSlug(name)}-${Math.random().toString(36).substring(2, 7)}`;
    const sessionSearchTerms = removeVietnameseTones(
      `${name} ${finalLocation || ''} ${hostName || ''} ${resolvedLocation.venueSearchText} ${SPORT_SEARCH_TOKENS[sportType]}`
    ).toLowerCase();
    const session = await this.prisma.session.create({
      data: {
        name,
        slug: sessionSlug,
        hostId,
        sportType,
        numberOfCourts: finalNumberOfCourts,
        sessionDuration,
        maxPlayersPerCourt,
        requirePlayerInfo,
        allowGuestJoin,
        allowNewPlayers,
        registrationOpen,
        autoCheckIn,
        allowZaloContact,
        isInternal,
        accessCode,
        requiredLevels: requiredLevels || [],
        searchTerms: sessionSearchTerms,

        // Scheduled times (planned)
        scheduledStartTime: scheduledStart,
        scheduledEndTime: scheduledEnd,
        gracePeriodEnd,

        // Keep startTime/endTime for backward compat (display purposes)
        startTime: scheduledStart,
        endTime: scheduledEnd,

        status: 'PREPARING',
        description,
        notes: createSessionDto.notes ?? null,
        location: finalLocation,
        customLocationName: resolvedLocation.customLocationName,
        customLocationAddress: resolvedLocation.customLocationAddress,
        customLocationPlaceId: resolvedLocation.customLocationPlaceId,
        customLocationLat: resolvedLocation.customLocationLat,
        customLocationLng: resolvedLocation.customLocationLng,
        customLocationDistrict: resolvedLocation.customLocationDistrict,
        customLocationCity: resolvedLocation.customLocationCity,
        hostName,
        hostPhone,
        clubId: clubId || null,
        venueId,
        courtColor: courtColor || '#179a3b',
        defaultMatchType: defaultMatchType || 'DOUBLES',
        shuttlecock,
        coverPhoto,
        coverPhotoPublicId,
        images: images || [],
        imagePublicIds: imagePublicIds || [],
        referenceVideoUrl: normalizedReferenceVideoUrl,
      },
      include: {
        host: {
          select: {
            id: true,
            name: true,
            email: true,
            image: true,
          },
        },
        venue: true,
        club: {
          select: {
            id: true,
            name: true,
            color: true,
          },
        },
      },
    });

    // Create courts for the session
    const courts: Array<{
      sessionId: string;
      courtNumber: number;
      courtName: string | null;
      direction: CourtDirection;
      status: 'EMPTY';
    }> = [];

    if (courtsConfig && Array.isArray(courtsConfig)) {
      // Use provided courts configuration
      for (const courtConfig of courtsConfig) {
        courts.push({
          sessionId: session.id,
          courtNumber: courtConfig.courtNumber,
          courtName: courtConfig.courtName || null,
          direction: courtConfig.direction || CourtDirection.HORIZONTAL,
          status: 'EMPTY' as const,
        });
      }
    } else {
      // Use default sequential courts
      for (let i = 1; i <= session.numberOfCourts; i++) {
        courts.push({
          sessionId: session.id,
          courtNumber: i,
          courtName: null,
          direction: CourtDirection.HORIZONTAL,
          status: 'EMPTY' as const,
        });
      }
    }

    await this.prisma.court.createMany({
      data: courts,
    });

    // Create fee configuration if provided
    if (createSessionDto.feeConfig) {
      await this.prisma.sessionFeeConfig.create({
        data: {
          sessionId: session.id,
          feeType: createSessionDto.feeConfig.feeType,
          maleFee: createSessionDto.feeConfig.maleFee ?? null,
          femaleFee: createSessionDto.feeConfig.femaleFee ?? null,
          notes: createSessionDto.feeConfig.notes ?? null,
        },
      });
    }

    if (await this.featureFlags.isEnabled(NEWSFEED_SESSION_CREATED_FLAG)) {
      await this.activityFeedService.postSessionCreated({
        id: session.id,
        slug: session.slug,
        name: session.name,
        hostId,
        coverPhoto: session.coverPhoto,
        scheduledStartTime: session.scheduledStartTime,
        location: session.location,
        isCrawled: session.isCrawled,
        isInternal: session.isInternal,
        sportType: session.sportType,
      });
    }

    // Return session with courts and feeConfig
    return this.prisma.session.findUnique({
      where: { id: session.id },
      include: {
        host: {
          select: {
            id: true,
            name: true,
            email: true,
            image: true,
          },
        },
        courts: {
          orderBy: { courtNumber: 'asc' },
        },
        players: {
          orderBy: { playerNumber: 'asc' },
          select: {
            id: true,
            playerNumber: true,
            joinCode: true,
            qrCodeData: true,
            name: true,
            isJoined: true,

            isClubMember: true,
            clubId: true,
            club: {
              select: {
                id: true,
                name: true,
                color: true,
              },
            },
            isGuest: true,
            user: {
              select: {
                image: true,
              },
            },
          },
        },
        feeConfig: true,
        club: {
          select: {
            id: true,
            name: true,
            color: true,
          },
        },
        _count: {
          select: {
            players: { where: { registrationStatus: 'APPROVED' as const } },
            courts: true,
          },
        },
      },
    });
  }

  async update(
    id: string,
    updateSessionDto: UpdateSessionDto,
    userId: string,
    role?: string
  ) {
    const existingSession = await this.prisma.session.findUnique({
      where: { id },
    });

    if (!existingSession) {
      throw new NotFoundException('Session not found');
    }

    if (existingSession.isCrawled) {
      throw new ForbiddenException(
        'Crawled (vãng lai) sessions are view-only and cannot be modified.'
      );
    }

    await this.sessionAccess.assertAccess(
      existingSession,
      userId,
      role,
      'SESSION',
      'session.update'
    );

    // Validate requiredLevels if provided
    if (updateSessionDto.requiredLevels !== undefined) {
      if (!Array.isArray(updateSessionDto.requiredLevels)) {
        throw new BadRequestException('requiredLevels must be an array');
      }

      const validLevels = VALID_LEVELS;
      const invalidLevels = updateSessionDto.requiredLevels.filter(
        (level) => !validLevels.includes(level)
      );

      if (invalidLevels.length > 0) {
        throw new BadRequestException(
          `Invalid level values: ${invalidLevels.join(', ')}. Valid levels are: ${validLevels.join(', ')}`
        );
      }
    }

    const hasExplicitLocationUpdate =
      updateSessionDto.locationType !== undefined ||
      updateSessionDto.venueId !== undefined ||
      updateSessionDto.customLocation !== undefined;
    const resolvedLocation = hasExplicitLocationUpdate
      ? await this.sessionInput.resolveSessionLocation(updateSessionDto)
      : undefined;

    const updatedSportType =
      updateSessionDto.sportType ??
      normalizeSportType(existingSession.sportType);
    const targetVenueId = hasExplicitLocationUpdate
      ? resolvedLocation?.venueId
      : existingSession.venueId;
    await this.sessionInput.resolveSessionSportType(
      targetVenueId,
      updatedSportType
    );

    // Recompute searchTerms if any searchable field is being updated
    const needsSearchTermsUpdate =
      updateSessionDto.name !== undefined ||
      updateSessionDto.location !== undefined ||
      updateSessionDto.hostName !== undefined ||
      updateSessionDto.venue !== undefined ||
      updateSessionDto.sportType !== undefined ||
      hasExplicitLocationUpdate;
    let updatedSearchTerms: string | undefined;
    if (needsSearchTermsUpdate) {
      const updatedName = updateSessionDto.name ?? existingSession.name;
      const updatedLocation =
        resolvedLocation?.location ??
        updateSessionDto.location ??
        existingSession.location;
      const updatedHostName =
        updateSessionDto.hostName ?? existingSession.hostName;
      let venueNameAddress = '';
      if (resolvedLocation) {
        venueNameAddress = resolvedLocation.venueSearchText;
      } else if (updateSessionDto.venue) {
        venueNameAddress = `${updateSessionDto.venue.name} ${updateSessionDto.venue.address}`;
      } else if (existingSession.venueId) {
        const v = await this.prisma.venue.findUnique({
          where: { id: existingSession.venueId },
          select: { name: true, address: true },
        });
        if (v) venueNameAddress = `${v.name} ${v.address}`;
      }
      updatedSearchTerms = removeVietnameseTones(
        `${updatedName} ${updatedLocation || ''} ${updatedHostName || ''} ${venueNameAddress} ${SPORT_SEARCH_TOKENS[updatedSportType]}`
      ).toLowerCase();
    }
    const normalizedReferenceVideoUrl =
      this.sessionInput.normalizeReferenceVideoUrl(
        updateSessionDto.referenceVideoUrl
      );

    let updatedIsInternal = existingSession.isInternal;
    let updatedAccessCode = existingSession.accessCode;
    if (updateSessionDto.isInternal !== undefined) {
      updatedIsInternal = updateSessionDto.isInternal;
      if (updatedIsInternal) {
        if (updateSessionDto.accessCode?.trim()) {
          updatedAccessCode = updateSessionDto.accessCode.trim().toUpperCase();
        } else if (!updatedAccessCode) {
          updatedAccessCode =
            await this.sessionInput.generateUniqueSessionAccessCode();
        }
      }
    } else if (updateSessionDto.accessCode?.trim()) {
      updatedAccessCode = updateSessionDto.accessCode.trim().toUpperCase();
    }

    const session = await this.prisma.session.update({
      where: { id },
      data: {
        name: updateSessionDto.name,
        sportType: updateSessionDto.sportType,
        numberOfCourts: updateSessionDto.numberOfCourts,
        sessionDuration: updateSessionDto.sessionDuration,
        maxPlayersPerCourt: updateSessionDto.maxPlayersPerCourt,
        requirePlayerInfo: updateSessionDto.requirePlayerInfo,
        allowGuestJoin: updateSessionDto.allowGuestJoin,
        allowNewPlayers: updateSessionDto.allowNewPlayers,
        registrationOpen: updateSessionDto.registrationOpen,
        // Frozen once started so players already on court never contradict the rule
        autoCheckIn:
          existingSession.status === 'PREPARING'
            ? updateSessionDto.autoCheckIn
            : undefined,
        allowZaloContact: updateSessionDto.allowZaloContact,
        isInternal: updatedIsInternal,
        accessCode: updatedAccessCode,
        requiredLevels:
          updateSessionDto.requiredLevels !== undefined
            ? updateSessionDto.requiredLevels
            : undefined,
        startTime: updateSessionDto.startTime
          ? new Date(updateSessionDto.startTime)
          : undefined,
        endTime: updateSessionDto.endTime
          ? new Date(updateSessionDto.endTime)
          : undefined,
        // The scheduler reads the scheduled pair (reminders, auto-start) and
        // gracePeriodEnd (auto-finalize). Before a session starts they mirror
        // startTime/endTime, so a rescheduled session must move them too.
        ...(existingSession.status === 'PREPARING' && updateSessionDto.startTime
          ? { scheduledStartTime: new Date(updateSessionDto.startTime) }
          : {}),
        ...(existingSession.status === 'PREPARING' && updateSessionDto.endTime
          ? {
              scheduledEndTime: new Date(updateSessionDto.endTime),
              gracePeriodEnd: new Date(
                new Date(updateSessionDto.endTime).getTime() + 30 * 60 * 1000
              ),
            }
          : {}),
        description: updateSessionDto.description,
        notes: updateSessionDto.notes,
        location: hasExplicitLocationUpdate
          ? resolvedLocation?.location
          : updateSessionDto.location,
        customLocationName: hasExplicitLocationUpdate
          ? resolvedLocation?.customLocationName
          : undefined,
        customLocationAddress: hasExplicitLocationUpdate
          ? resolvedLocation?.customLocationAddress
          : undefined,
        customLocationPlaceId: hasExplicitLocationUpdate
          ? resolvedLocation?.customLocationPlaceId
          : undefined,
        customLocationLat: hasExplicitLocationUpdate
          ? resolvedLocation?.customLocationLat
          : undefined,
        customLocationLng: hasExplicitLocationUpdate
          ? resolvedLocation?.customLocationLng
          : undefined,
        customLocationDistrict: hasExplicitLocationUpdate
          ? resolvedLocation?.customLocationDistrict
          : undefined,
        customLocationCity: hasExplicitLocationUpdate
          ? resolvedLocation?.customLocationCity
          : undefined,
        hostName: updateSessionDto.hostName,
        searchTerms: updatedSearchTerms,
        hostPhone: updateSessionDto.hostPhone,
        club:
          updateSessionDto.clubId !== undefined
            ? updateSessionDto.clubId
              ? { connect: { id: updateSessionDto.clubId } }
              : { disconnect: true }
            : undefined,
        courtColor: updateSessionDto.courtColor,
        defaultMatchType: updateSessionDto.defaultMatchType,
        shuttlecock: updateSessionDto.shuttlecock,
        coverPhoto: updateSessionDto.coverPhoto,
        coverPhotoPublicId: updateSessionDto.coverPhotoPublicId,
        images: updateSessionDto.images,
        imagePublicIds: updateSessionDto.imagePublicIds,
        referenceVideoUrl: normalizedReferenceVideoUrl,
        venue: hasExplicitLocationUpdate
          ? resolvedLocation?.venueId
            ? { connect: { id: resolvedLocation.venueId } }
            : { disconnect: true }
          : updateSessionDto.venue
            ? {
                connectOrCreate: {
                  where: { placeId: updateSessionDto.venue.placeId },
                  create: {
                    placeId: updateSessionDto.venue.placeId,
                    name: updateSessionDto.venue.name,
                    address: updateSessionDto.venue.address,
                    lat: updateSessionDto.venue.lat,
                    lng: updateSessionDto.venue.lng,
                    district: updateSessionDto.venue.district,
                    city: updateSessionDto.venue.city,
                  },
                },
              }
            : undefined,
      },
      include: {
        host: {
          select: {
            id: true,
            name: true,
            email: true,
            image: true,
          },
        },
        feeConfig: true,
        venue: true,
        club: {
          select: {
            id: true,
            name: true,
            color: true,
          },
        },
      },
    });
    // Handle court sync when courts array is explicitly provided.
    // Uses id-based matching to safely create, update, and delete courts
    // without conflicts from custom court numbers.
    if (updateSessionDto.courts && Array.isArray(updateSessionDto.courts)) {
      const existingCourts = await this.prisma.court.findMany({
        where: { sessionId: id },
        orderBy: { courtNumber: 'asc' },
      });

      const existingCourtMap = new Map(existingCourts.map((c) => [c.id, c]));

      const courtsWithId = updateSessionDto.courts.filter(
        (c) => c.id && existingCourtMap.has(c.id)
      );
      const courtsToCreate = updateSessionDto.courts.filter((c) => !c.id);
      const keptIds = new Set(courtsWithId.map((c) => c.id));
      const courtsToDelete = existingCourts.filter((c) => !keptIds.has(c.id));

      // Delete removed courts (only if they have no active match)
      if (courtsToDelete.length > 0) {
        await this.prisma.court.deleteMany({
          where: {
            id: { in: courtsToDelete.map((c) => c.id) },
            status: 'EMPTY',
          },
        });
      }

      // Two-pass rename to avoid unique constraint conflicts during renaming
      if (courtsWithId.length > 0) {
        // Pass 1: assign temp courtNumbers
        for (let i = 0; i < courtsWithId.length; i++) {
          await this.prisma.court.update({
            where: { id: courtsWithId[i].id as string },
            data: { courtNumber: 100000 + i },
          });
        }
        // Pass 2: set final values
        for (const courtConfig of courtsWithId) {
          await this.prisma.court.update({
            where: { id: courtConfig.id as string },
            data: {
              courtNumber: courtConfig.courtNumber,
              courtName: courtConfig.courtName ?? null,
              direction: courtConfig.direction,
            },
          });
        }
      }

      // Create new courts (those without an id)
      if (courtsToCreate.length > 0) {
        await this.prisma.court.createMany({
          data: courtsToCreate.map((c) => ({
            sessionId: id,
            courtNumber: c.courtNumber,
            courtName: c.courtName || null,
            direction: c.direction || CourtDirection.HORIZONTAL,
            status: 'EMPTY' as const,
          })),
        });
      }
    } else if (
      // Count-only change (no courts array provided): add/remove courts sequentially
      updateSessionDto.numberOfCourts !== undefined &&
      updateSessionDto.numberOfCourts !== existingSession.numberOfCourts
    ) {
      if (updateSessionDto.numberOfCourts > existingSession.numberOfCourts) {
        const newCourts: Array<{
          sessionId: string;
          courtNumber: number;
          courtName: null;
          direction: CourtDirection;
          status: 'EMPTY';
        }> = [];
        for (
          let i = existingSession.numberOfCourts + 1;
          i <= updateSessionDto.numberOfCourts;
          i++
        ) {
          newCourts.push({
            sessionId: id,
            courtNumber: i,
            courtName: null,
            direction: CourtDirection.HORIZONTAL,
            status: 'EMPTY' as const,
          });
        }
        await this.prisma.court.createMany({ data: newCourts });
      } else if (
        updateSessionDto.numberOfCourts < existingSession.numberOfCourts
      ) {
        await this.prisma.court.deleteMany({
          where: {
            sessionId: id,
            courtNumber: { gt: updateSessionDto.numberOfCourts },
            status: 'EMPTY',
          },
        });
      }
    }

    // Handle fee configuration updates
    if (updateSessionDto.feeConfig !== undefined) {
      const existingFeeConfig = await this.prisma.sessionFeeConfig.findUnique({
        where: { sessionId: id },
      });

      if (updateSessionDto.feeConfig === null) {
        // Delete fee config if explicitly set to null
        if (existingFeeConfig) {
          await this.prisma.sessionFeeConfig.delete({
            where: { sessionId: id },
          });
        }
      } else if (existingFeeConfig) {
        // Update existing fee config
        await this.prisma.sessionFeeConfig.update({
          where: { sessionId: id },
          data: {
            feeType: updateSessionDto.feeConfig.feeType,
            maleFee: updateSessionDto.feeConfig.maleFee ?? null,
            femaleFee: updateSessionDto.feeConfig.femaleFee ?? null,
            notes: updateSessionDto.feeConfig.notes ?? null,
          },
        });
      } else {
        // Create new fee config
        await this.prisma.sessionFeeConfig.create({
          data: {
            sessionId: id,
            feeType: updateSessionDto.feeConfig.feeType,
            maleFee: updateSessionDto.feeConfig.maleFee ?? null,
            femaleFee: updateSessionDto.feeConfig.femaleFee ?? null,
            notes: updateSessionDto.feeConfig.notes ?? null,
          },
        });
      }
    }

    this.sessionsGateway.notifySessionUpdate(id);
    void this.changeNotifier.scheduleChanged(existingSession, session, userId);

    return session;
  }

  /**
   * Applies each item through `update` so bulk edits get exactly the same
   * validation and side effects as a single edit. Deliberately not one
   * transaction: `update` spans several writes and a socket notify, and the
   * client reports which sessions failed rather than rolling all back.
   */
  async bulkUpdate(
    items: { id: string; changes: UpdateSessionDto }[],
    userId: string,
    role?: string
  ) {
    const seen = new Set<string>();
    const updated: Awaited<ReturnType<SessionsService['update']>>[] = [];
    const failed: { id: string; message: string }[] = [];

    for (const item of items) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      try {
        const changesTime =
          item.changes.startTime !== undefined ||
          item.changes.endTime !== undefined ||
          item.changes.sessionDuration !== undefined;
        if (changesTime) {
          const existing = await this.prisma.session.findUnique({
            where: { id: item.id },
            select: { status: true },
          });
          if (existing && existing.status !== SessionStatus.PREPARING) {
            throw new BadRequestException(
              'Time can only change before the session starts'
            );
          }
        }
        updated.push(await this.update(item.id, item.changes, userId, role));
      } catch (error) {
        if (!(error instanceof HttpException)) throw error;
        failed.push({ id: item.id, message: error.message });
      }
    }

    return { updated, failed };
  }

  /**
   * Cancels each session through the single-session rules, one at a time, so
   * a session that has already started fails on its own instead of blocking
   * the rest. `updated` mirrors `bulkUpdate`'s shape so clients share a parser.
   */
  async bulkCancel(sessionIds: string[], userId: string, role: string) {
    const seen = new Set<string>();
    const updated: Awaited<ReturnType<SessionLifecycleService['cancel']>>[] =
      [];
    const failed: { id: string; message: string }[] = [];

    for (const id of sessionIds) {
      if (seen.has(id)) continue;
      seen.add(id);
      try {
        updated.push(await this.lifecycle.cancel(id, userId, role));
      } catch (error) {
        if (!(error instanceof HttpException)) throw error;
        failed.push({ id, message: error.message });
      }
    }

    return { updated, failed };
  }

  async bulkDelete(sessionIds: string[], userId?: string, role?: string) {
    if (!sessionIds || sessionIds.length === 0) {
      return { count: 0 };
    }

    // If not admin, verify ownership of all sessions
    if (role !== 'ADMIN') {
      const notOwned = await this.prisma.session.count({
        where: {
          id: { in: sessionIds },
          hostId: { not: userId },
        },
      });
      if (notOwned > 0) {
        throw new ForbiddenException(
          'Not authorized to delete one or more sessions'
        );
      }
    }

    const notifyDeleted = await this.changeNotifier.prepareDeletion(
      sessionIds,
      userId
    );
    await this.prisma.$transaction(async (tx) => {
      await tx.player.deleteMany({ where: { sessionId: { in: sessionIds } } });
      await tx.session.deleteMany({ where: { id: { in: sessionIds } } });
    });
    void notifyDeleted();

    return { count: sessionIds.length };
  }

  async remove(id: string, userId?: string, role?: string) {
    const existingSession = await this.prisma.session.findUnique({
      where: { id },
    });

    if (!existingSession) {
      throw new NotFoundException('Session not found');
    }

    // Crawled (vãng lai) sessions are view-only; only admins may remove a bad
    // import manually (the cleanup cron deletes them directly, bypassing this).
    if (existingSession.isCrawled && role !== 'ADMIN') {
      throw new ForbiddenException(
        'Crawled (vãng lai) sessions are view-only and cannot be deleted.'
      );
    }

    // Authorization check: only session owner or admin can delete
    if (role !== 'ADMIN' && existingSession.hostId !== userId) {
      throw new ForbiddenException('Not authorized to delete this session');
    }

    const notifyDeleted = await this.changeNotifier.prepareDeletion(
      [id],
      userId
    );

    // Delete all players related to this session
    await this.prisma.player.deleteMany({
      where: { sessionId: id },
    });

    // Delete session (cascade will delete related courts, matches)
    await this.prisma.session.delete({
      where: { id },
    });

    void notifyDeleted();

    return { message: 'Session and related players deleted successfully' };
  }

  // ---- SessionListingService / SessionDiscoveryService
  findAll(...args: Parameters<SessionListingService['findAll']>) {
    return this.listing.findAll(...args);
  }

  getPublicSessions(
    ...args: Parameters<SessionListingService['getPublicSessions']>
  ) {
    return this.listing.getPublicSessions(...args);
  }

  findAvailable(...args: Parameters<SessionDiscoveryService['findAvailable']>) {
    return this.discovery.findAvailable(...args);
  }

  // ---- SessionSuggestionsService
  getSuggestions(
    ...args: Parameters<SessionSuggestionsService['getSuggestions']>
  ) {
    return this.suggestions.getSuggestions(...args);
  }

  // ---- SessionRecommendationsService
  getSessionRecommendations(
    ...args: Parameters<
      SessionRecommendationsService['getSessionRecommendations']
    >
  ) {
    return this.recommendations.getSessionRecommendations(...args);
  }

  // ---- SessionLifecycleService
  updateBulkStatus(
    ...args: Parameters<SessionLifecycleService['updateBulkStatus']>
  ) {
    return this.lifecycle.updateBulkStatus(...args);
  }

  updateStatus(...args: Parameters<SessionLifecycleService['updateStatus']>) {
    return this.lifecycle.updateStatus(...args);
  }

  cancel(...args: Parameters<SessionLifecycleService['cancel']>) {
    return this.lifecycle.cancel(...args);
  }

  autoStart(...args: Parameters<SessionLifecycleService['autoStart']>) {
    return this.lifecycle.autoStart(...args);
  }

  start(...args: Parameters<SessionLifecycleService['start']>) {
    return this.lifecycle.start(...args);
  }

  end(...args: Parameters<SessionLifecycleService['end']>) {
    return this.lifecycle.end(...args);
  }

  // ---- SessionLiveService
  getStatus(...args: Parameters<SessionLiveService['getStatus']>) {
    return this.live.getStatus(...args);
  }

  getPlayers(...args: Parameters<SessionLiveService['getPlayers']>) {
    return this.live.getPlayers(...args);
  }

  getCourts(...args: Parameters<SessionLiveService['getCourts']>) {
    return this.live.getCourts(...args);
  }

  getMatches(...args: Parameters<SessionLiveService['getMatches']>) {
    return this.live.getMatches(...args);
  }

  // ---- SessionQueueService
  autoAssign(...args: Parameters<SessionQueueService['autoAssign']>) {
    return this.queue.autoAssign(...args);
  }

  getWaitingQueue(...args: Parameters<SessionQueueService['getWaitingQueue']>) {
    return this.queue.getWaitingQueue(...args);
  }

  updateWaitTimes(...args: Parameters<SessionQueueService['updateWaitTimes']>) {
    return this.queue.updateWaitTimes(...args);
  }

  getWaitTimeStats(
    ...args: Parameters<SessionQueueService['getWaitTimeStats']>
  ) {
    return this.queue.getWaitTimeStats(...args);
  }

  // ---- SessionMediaService
  uploadCoverPhoto(
    ...args: Parameters<SessionMediaService['uploadCoverPhoto']>
  ) {
    return this.media.uploadCoverPhoto(...args);
  }

  deleteCoverPhoto(
    ...args: Parameters<SessionMediaService['deleteCoverPhoto']>
  ) {
    return this.media.deleteCoverPhoto(...args);
  }

  updateSessionImages(
    ...args: Parameters<SessionMediaService['updateSessionImages']>
  ) {
    return this.media.updateSessionImages(...args);
  }

  updateSessionBanner(
    ...args: Parameters<SessionMediaService['updateSessionBanner']>
  ) {
    return this.media.updateSessionBanner(...args);
  }

  // ---- SessionBulkService
  cloneSession(...args: Parameters<SessionBulkService['cloneSession']>) {
    return this.bulk.cloneSession(...args);
  }

  createBulkSessions(
    ...args: Parameters<SessionBulkService['createBulkSessions']>
  ) {
    return this.bulk.createBulkSessions(...args);
  }

  // ---- CrawledSessionService
  createCrawledSession(
    ...args: Parameters<CrawledSessionService['createCrawledSession']>
  ) {
    return this.crawled.createCrawledSession(...args);
  }
}
