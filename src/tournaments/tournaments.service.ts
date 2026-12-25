import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { CreateTournamentDto } from './dto/create-tournament.dto';
import { UpdateTournamentDto } from './dto/update-tournament.dto';
import { VENUE_PUBLIC_OMIT } from '../venues/venues.service';
import { TournamentStatus, ScheduleType, SportType } from '@prisma/client';
import { ScheduleService } from './services/schedule.service';
import {
  TournamentsGateway,
  TournamentEventType,
} from './realtime/tournaments.gateway';
import { ActivityFeedService } from '../activities/activity-feed.service';
import { PointsService } from '../points/points.service';
import {
  isTournamentDateExpired,
  isTournamentStartDateInPast,
} from './tournament-date';
import { TournamentCommonService } from './services/tournament-common.service';
import { TournamentDiscoveryService } from './services/tournament-discovery.service';
import { TournamentQueryService } from './services/tournament-query.service';
import { TournamentDuplicationService } from './services/tournament-duplication.service';
import { TournamentVenuesService } from './services/tournament-venues.service';
import { TournamentParticipantsService } from './services/tournament-participants.service';

/**
 * Facade for tournament use cases. Tournament create/update/remove live here.
 * Everything else is delegated to focused services under `./services/`, so
 * callers keep one entry point and an unchanged API.
 */
import { TournamentCancellationNotifierService } from './services/tournament-cancellation-notifier.service';
import { TournamentChangeNotifierService } from './services/tournament-change-notifier.service';
@Injectable()
export class TournamentsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly scheduleService: ScheduleService,
    private readonly gateway: TournamentsGateway,
    private readonly activityFeedService: ActivityFeedService,
    private readonly pointsService: PointsService,
    private readonly common: TournamentCommonService,
    private readonly discovery: TournamentDiscoveryService,
    private readonly query: TournamentQueryService,
    private readonly duplication: TournamentDuplicationService,
    private readonly venues: TournamentVenuesService,
    private readonly participants: TournamentParticipantsService,
    private readonly cancellationNotifier: TournamentCancellationNotifierService,
    private readonly changeNotifier: TournamentChangeNotifierService
  ) {}

  async create(dto: CreateTournamentDto, hostId: string) {
    const { name, description, startDate, endDate, venueId, location } = dto;

    const start = new Date(startDate);
    const end = new Date(endDate);

    if (isNaN(start.getTime()) || isNaN(end.getTime())) {
      throw new BadRequestException('Invalid date format');
    }

    if (start > end) {
      throw new BadRequestException('End date must not be before start date');
    }
    if (isTournamentStartDateInPast(start)) {
      throw new BadRequestException('Start date cannot be in the past');
    }

    // Resolve the primary venue. Never create a Venue record here — either
    // link an existing one (by id or placeId) or fall back to an inline
    // TournamentVenue row.
    let resolvedVenueId: string | null = null;
    if (venueId) {
      const venue = await this.prisma.venue.findUnique({
        where: { id: venueId },
      });
      if (!venue) throw new NotFoundException('Venue not found');
      resolvedVenueId = venueId;
    } else if (location?.placeId) {
      const venue = await this.prisma.venue.findUnique({
        where: { placeId: location.placeId },
      });
      if (venue) resolvedVenueId = venue.id;
    }

    const slug = await this.common.uniqueSlug(name);

    const created = await this.prisma.$transaction(async (tx) => {
      const tournament = await tx.tournament.create({
        data: {
          name,
          description: description?.trim() || null,
          slug,
          startDate: start,
          endDate: end,
          hostId,
          venueId: resolvedVenueId ?? undefined,
          sportType: (dto.sportType ?? 'BADMINTON') as SportType,
          status: 'PREPARING',
        },
      });

      if (resolvedVenueId) {
        await tx.tournamentVenue.create({
          data: {
            tournamentId: tournament.id,
            venueId: resolvedVenueId,
            isPrimary: true,
          },
        });
      } else if (location) {
        await tx.tournamentVenue.create({
          data: {
            tournamentId: tournament.id,
            venueId: null,
            isPrimary: true,
            name: location.name,
            acronym: location.acronym ?? null,
            placeId: location.placeId ?? null,
            address: location.address ?? null,
            lat: location.lat ?? null,
            lng: location.lng ?? null,
            district: location.district ?? null,
            city: location.city ?? null,
          },
        });
      }

      return tournament;
    });

    const tournament = await this.prisma.tournament.findUnique({
      where: { id: created.id },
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
        tournamentVenues: {
          include: {
            venue: { omit: VENUE_PUBLIC_OMIT },
            courts: { orderBy: { courtNumber: 'asc' } },
          },
          orderBy: [{ isPrimary: 'desc' }, { createdAt: 'asc' }],
        },
        categories: true,
        umpires: true,
        scoringDevices: true,
        courts: {
          orderBy: {
            courtNumber: 'asc',
          },
        },
        _count: {
          select: {
            players: true,
            pairs: true,
            categories: true,
          },
        },
      },
    });

    return tournament;
  }

  async update(
    id: string,
    dto: UpdateTournamentDto,
    userId: string,
    role?: string
  ) {
    const existingTournament = await this.prisma.tournament.findUnique({
      where: { id },
    });

    if (!existingTournament) {
      throw new NotFoundException('Tournament not found');
    }

    if (existingTournament.hostId !== userId && role !== 'ADMIN') {
      throw new ForbiddenException('You can only update your own tournaments');
    }

    const updateData: {
      name?: string;
      description?: string | null;
      startDate?: Date;
      endDate?: Date;
      status?: TournamentStatus;
      sportType?: SportType;
      isPublished?: boolean;
      scheduleType?: ScheduleType;
      venueId?: string | null;
      coverPhoto?: string;
      coverPhotoPublicId?: string;
      youtubeVideoUrls?: string[];
      contactName?: string | null;
      contactEmail?: string | null;
      contactPhone?: string | null;
      registrationOpen?: boolean;
      registrationDeadline?: Date | null;
    } = {};

    if (dto.name !== undefined) {
      updateData.name = dto.name;
    }

    if (dto.description !== undefined) {
      const trimmed =
        typeof dto.description === 'string' ? dto.description.trim() : null;
      updateData.description = trimmed ? trimmed : null;
    }

    if (dto.startDate !== undefined) {
      const start = new Date(dto.startDate);
      if (isNaN(start.getTime())) {
        throw new BadRequestException('Invalid startDate format');
      }
      updateData.startDate = start;
    }

    if (dto.endDate !== undefined) {
      const end = new Date(dto.endDate);
      if (isNaN(end.getTime())) {
        throw new BadRequestException('Invalid endDate format');
      }
      updateData.endDate = end;
    }

    if (dto.status !== undefined) {
      updateData.status = dto.status as TournamentStatus;
    }

    if (dto.sportType !== undefined) {
      updateData.sportType = dto.sportType as SportType;
    }

    if (dto.isPublished !== undefined) {
      updateData.isPublished = dto.isPublished;
    }

    if (dto.scheduleType !== undefined) {
      updateData.scheduleType = dto.scheduleType as ScheduleType;
    }

    if (dto.venueId !== undefined) {
      if (dto.venueId) {
        const venue = await this.prisma.venue.findUnique({
          where: { id: dto.venueId },
        });
        if (!venue) throw new NotFoundException('Venue not found');
      }
      updateData.venueId = dto.venueId || null;
    }

    if (dto.coverPhoto !== undefined) {
      updateData.coverPhoto = dto.coverPhoto;
    }

    if (dto.coverPhotoPublicId !== undefined) {
      updateData.coverPhotoPublicId = dto.coverPhotoPublicId;
    }

    if (dto.youtubeVideoUrls !== undefined) {
      updateData.youtubeVideoUrls = dto.youtubeVideoUrls;
    }

    if (dto.contactName !== undefined) {
      const trimmed =
        typeof dto.contactName === 'string' ? dto.contactName.trim() : null;
      updateData.contactName = trimmed ? trimmed : null;
    }

    if (dto.contactEmail !== undefined) {
      const trimmed =
        typeof dto.contactEmail === 'string' ? dto.contactEmail.trim() : null;
      updateData.contactEmail = trimmed ? trimmed : null;
    }

    if (dto.contactPhone !== undefined) {
      const trimmed =
        typeof dto.contactPhone === 'string' ? dto.contactPhone.trim() : null;
      updateData.contactPhone = trimmed ? trimmed : null;
    }

    if (dto.registrationOpen !== undefined) {
      updateData.registrationOpen = dto.registrationOpen;
    }

    if (dto.registrationDeadline !== undefined) {
      const deadline =
        dto.registrationDeadline === null
          ? null
          : new Date(dto.registrationDeadline);
      if (deadline && isNaN(deadline.getTime())) {
        throw new BadRequestException('Invalid registrationDeadline format');
      }
      updateData.registrationDeadline = deadline;
    }

    // Validate date range only when dates are being changed
    if (updateData.startDate || updateData.endDate) {
      const finalStartDate =
        updateData.startDate ?? existingTournament.startDate;
      const finalEndDate = updateData.endDate ?? existingTournament.endDate;
      if (finalStartDate > finalEndDate) {
        throw new BadRequestException('End date must not be before start date');
      }
      if (
        updateData.startDate &&
        isTournamentStartDateInPast(updateData.startDate)
      ) {
        throw new BadRequestException('Start date cannot be in the past');
      }
    }

    const finalEndDate = updateData.endDate ?? existingTournament.endDate;

    if (updateData.isPublished === true && !existingTournament.isPublished) {
      if (isTournamentDateExpired(finalEndDate)) {
        throw new BadRequestException(
          'An expired tournament cannot be published'
        );
      }
      await this.assertTournamentReadyToPublish(
        id,
        Boolean(existingTournament.venueId)
      );
    }

    const isStarting =
      existingTournament.status === TournamentStatus.PREPARING &&
      updateData.status === TournamentStatus.IN_PROGRESS;
    const isRestoring =
      existingTournament.status === TournamentStatus.CANCELLED &&
      updateData.status === TournamentStatus.PREPARING;
    if ((isStarting || isRestoring) && isTournamentDateExpired(finalEndDate)) {
      throw new BadRequestException(
        'Update the tournament dates before starting or restoring it'
      );
    }

    // Require complete team rosters when publishing the tournament. Incomplete
    // rosters are allowed while drafting; this is the gate before going public.
    if (updateData.isPublished === true && !existingTournament.isPublished) {
      await this.assertNoIncompleteTeamRegistrations(id);
    }

    const notifyMoved = await this.changeNotifier.prepareDetails(id, userId);
    const tournament = await this.prisma.$transaction(async (tx) => {
      // TournamentVenue is the source of truth for the venue list; keep it in
      // sync when the primary venue pointer is set through this endpoint.
      // Clearing the pointer (venueId: null) never touches TournamentVenue.
      if (updateData.venueId) {
        const existing = await tx.tournamentVenue.findFirst({
          where: { tournamentId: id, venueId: updateData.venueId },
        });
        const rowId =
          existing?.id ??
          (
            await tx.tournamentVenue.create({
              data: { tournamentId: id, venueId: updateData.venueId },
            })
          ).id;
        await tx.tournamentVenue.updateMany({
          where: { tournamentId: id, isPrimary: true, id: { not: rowId } },
          data: { isPrimary: false },
        });
        await tx.tournamentVenue.update({
          where: { id: rowId },
          data: { isPrimary: true },
        });
      }

      return tx.tournament.update({
        where: { id },
        data: updateData,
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
          tournamentVenues: {
            include: {
              venue: { omit: VENUE_PUBLIC_OMIT },
              courts: { orderBy: { courtNumber: 'asc' } },
            },
            orderBy: [{ isPrimary: 'desc' }, { createdAt: 'asc' }],
          },
          _count: {
            select: {
              players: true,
              pairs: true,
              categories: true,
            },
          },
        },
      });
    });

    void notifyMoved();

    // Keep the live queue consistent when the schedule type changes.
    if (dto.scheduleType !== undefined) {
      try {
        await this.scheduleService.syncQueueForScheduleType(
          id,
          dto.scheduleType as ScheduleType
        );
      } catch {
        // Queue sync is best-effort; the schedule type has already been saved.
      }
    }

    // Announce the tournament on the newsfeed the first time it goes public
    // (fire-and-forget, self-caught). This fires on publish, not on creation,
    // because a newly-created tournament is in PREPARING draft state and is not
    // yet visible to the public.
    if (updateData.isPublished === true && !existingTournament.isPublished) {
      const primaryVenue = tournament.tournamentVenues?.find(
        (tv) => tv.isPrimary
      );
      const venueName = tournament.venue?.name ?? primaryVenue?.name ?? null;
      void this.activityFeedService.postTournamentCreated({
        id: tournament.id,
        slug: tournament.slug,
        name: tournament.name,
        hostId: tournament.host.id,
        coverPhoto: tournament.coverPhoto,
        startDate: tournament.startDate,
        venueName,
        sportType: tournament.sportType,
      });
    }

    // When the tournament transitions to a terminal state, tell every spectator
    // (live overlays / scoreboards) so they can drop their socket and stop
    // consuming resources. Fire only on the actual transition, not on repeats.
    const becameTerminal =
      updateData.status !== undefined &&
      updateData.status !== existingTournament.status &&
      (updateData.status === TournamentStatus.FINISHED ||
        updateData.status === TournamentStatus.CANCELLED);
    if (becameTerminal) {
      this.gateway.notifyTournamentEvent(
        id,
        TournamentEventType.TOURNAMENT_ENDED,
        {
          status: updateData.status,
        }
      );

      if (updateData.status === TournamentStatus.CANCELLED) {
        // `existingTournament` still holds the status it had before.
        void this.cancellationNotifier
          .prepare(existingTournament, userId)
          .then((notify) => notify());
      }

      if (updateData.status === TournamentStatus.FINISHED) {
        // Announce champions on the newsfeed (fire-and-forget, self-caught).
        void this.activityFeedService.postTournamentFinished(id);
        // Ranking points: placement bonuses per category (fire-and-forget).
        void this.pointsService.awardTournamentPlacements(id);
      }
    }

    return tournament;
  }

  async remove(id: string, userId: string, role?: string) {
    const existingTournament = await this.prisma.tournament.findUnique({
      where: { id },
    });

    if (!existingTournament) {
      throw new NotFoundException('Tournament not found');
    }

    if (existingTournament.hostId !== userId && role !== 'ADMIN') {
      throw new ForbiddenException('You can only delete your own tournaments');
    }

    const notifyCancelled = await this.cancellationNotifier.prepare(
      existingTournament,
      userId,
      { deleted: true }
    );
    await this.prisma.tournament.delete({
      where: { id },
    });
    void notifyCancelled();

    return { message: 'Tournament deleted successfully' };
  }

  /**
   * Throws if any TEAM-mode registration in the tournament has an incomplete
   * roster (pair missing or fewer than teamSize members). Used as the gate
   * before publishing a tournament.
   */
  private async assertNoIncompleteTeamRegistrations(tournamentId: string) {
    const registrations = await this.prisma.categoryRegistration.findMany({
      where: {
        category: { tournamentId, registrationMode: 'TEAM' },
      },
      include: {
        category: true,
        pair: { include: { members: true } },
      },
    });
    const incomplete = registrations.find(
      (registration) =>
        !registration.pair ||
        registration.pair.members.length < registration.category.teamSize
    );
    if (incomplete) {
      throw new BadRequestException(
        'Team roster is incomplete. Add all required members before publishing the tournament.'
      );
    }
  }

  private async assertTournamentReadyToPublish(
    tournamentId: string,
    hasLegacyVenue: boolean
  ) {
    const [categoryCount, venueCount] = await Promise.all([
      this.prisma.category.count({ where: { tournamentId } }),
      this.prisma.tournamentVenue.count({ where: { tournamentId } }),
    ]);
    if (categoryCount === 0) {
      throw new BadRequestException(
        'Add at least one category before publishing the tournament'
      );
    }
    if (!hasLegacyVenue && venueCount === 0) {
      throw new BadRequestException(
        'Add a venue before publishing the tournament'
      );
    }
  }

  // ---- TournamentDiscoveryService
  findMyTournaments(
    ...args: Parameters<TournamentDiscoveryService['findMyTournaments']>
  ) {
    return this.discovery.findMyTournaments(...args);
  }

  getMyAccess(...args: Parameters<TournamentDiscoveryService['getMyAccess']>) {
    return this.discovery.getMyAccess(...args);
  }

  findAll(...args: Parameters<TournamentDiscoveryService['findAll']>) {
    return this.discovery.findAll(...args);
  }

  // ---- TournamentQueryService
  findOne(...args: Parameters<TournamentQueryService['findOne']>) {
    return this.query.findOne(...args);
  }

  getAllMatches(...args: Parameters<TournamentQueryService['getAllMatches']>) {
    return this.query.getAllMatches(...args);
  }

  getProgress(...args: Parameters<TournamentQueryService['getProgress']>) {
    return this.query.getProgress(...args);
  }

  getScoreboard(...args: Parameters<TournamentQueryService['getScoreboard']>) {
    return this.query.getScoreboard(...args);
  }

  getCourts(...args: Parameters<TournamentQueryService['getCourts']>) {
    return this.query.getCourts(...args);
  }

  // ---- TournamentDuplicationService
  duplicateTournament(
    ...args: Parameters<TournamentDuplicationService['duplicateTournament']>
  ) {
    return this.duplication.duplicateTournament(...args);
  }

  // ---- TournamentVenuesService
  getVenues(...args: Parameters<TournamentVenuesService['getVenues']>) {
    return this.venues.getVenues(...args);
  }

  addVenue(...args: Parameters<TournamentVenuesService['addVenue']>) {
    return this.venues.addVenue(...args);
  }

  async setPrimaryVenue(
    tournamentId: string,
    tournamentVenueId: string,
    actorId?: string
  ) {
    const notifyMoved = await this.changeNotifier.prepareDetails(
      tournamentId,
      actorId
    );
    const venue = await this.venues.setPrimaryVenue(
      tournamentId,
      tournamentVenueId
    );
    void notifyMoved();
    return venue;
  }

  async removeVenue(
    tournamentId: string,
    venueOrRecordId: string,
    actorId?: string
  ) {
    const notifyMoved = await this.changeNotifier.prepareDetails(
      tournamentId,
      actorId
    );
    const result = await this.venues.removeVenue(tournamentId, venueOrRecordId);
    void notifyMoved();
    return result;
  }

  // ---- TournamentParticipantsService
  getPlayers(...args: Parameters<TournamentParticipantsService['getPlayers']>) {
    return this.participants.getPlayers(...args);
  }

  createPlayer(
    ...args: Parameters<TournamentParticipantsService['createPlayer']>
  ) {
    return this.participants.createPlayer(...args);
  }

  previewBulkPlayers(
    ...args: Parameters<TournamentParticipantsService['previewBulkPlayers']>
  ) {
    return this.participants.previewBulkPlayers(...args);
  }

  createBulkPlayers(
    ...args: Parameters<TournamentParticipantsService['createBulkPlayers']>
  ) {
    return this.participants.createBulkPlayers(...args);
  }

  getPlayer(...args: Parameters<TournamentParticipantsService['getPlayer']>) {
    return this.participants.getPlayer(...args);
  }

  getPlayerMatches(
    ...args: Parameters<TournamentParticipantsService['getPlayerMatches']>
  ) {
    return this.participants.getPlayerMatches(...args);
  }

  updatePlayer(
    ...args: Parameters<TournamentParticipantsService['updatePlayer']>
  ) {
    return this.participants.updatePlayer(...args);
  }

  deletePlayer(
    ...args: Parameters<TournamentParticipantsService['deletePlayer']>
  ) {
    return this.participants.deletePlayer(...args);
  }

  getPairs(...args: Parameters<TournamentParticipantsService['getPairs']>) {
    return this.participants.getPairs(...args);
  }

  createPair(...args: Parameters<TournamentParticipantsService['createPair']>) {
    return this.participants.createPair(...args);
  }

  getPair(...args: Parameters<TournamentParticipantsService['getPair']>) {
    return this.participants.getPair(...args);
  }

  updatePair(...args: Parameters<TournamentParticipantsService['updatePair']>) {
    return this.participants.updatePair(...args);
  }

  deletePair(...args: Parameters<TournamentParticipantsService['deletePair']>) {
    return this.participants.deletePair(...args);
  }

  getPairMatches(
    ...args: Parameters<TournamentParticipantsService['getPairMatches']>
  ) {
    return this.participants.getPairMatches(...args);
  }
}
