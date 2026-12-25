/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-explicit-any */
import { Test, TestingModule } from '@nestjs/testing';
import { NotFoundException } from '@nestjs/common';
import { TournamentsService } from './tournaments.service';
import { TournamentCommonService } from './services/tournament-common.service';
import { TournamentDiscoveryService } from './services/tournament-discovery.service';
import { TournamentQueryService } from './services/tournament-query.service';
import { TournamentDuplicationService } from './services/tournament-duplication.service';
import { TournamentVenuesService } from './services/tournament-venues.service';
import { TournamentParticipantsService } from './services/tournament-participants.service';
import { TournamentCancellationNotifierService } from './services/tournament-cancellation-notifier.service';
import { TournamentPeopleNotifierService } from './services/tournament-people-notifier.service';
import { TournamentChangeNotifierService } from './services/tournament-change-notifier.service';
import { PrismaService } from '../prisma/prisma.service';
import { TournamentAccessService } from '../common/tournament-access/tournament-access.service';
import { ScheduleService } from './services/schedule.service';
import { TournamentsGateway } from './realtime/tournaments.gateway';
import { FavoritesService } from '../favorites/favorites.service';
import { ActivityFeedService } from '../activities/activity-feed.service';
import { PointsService } from '../points/points.service';
import { UserRecommendationContextService } from '../recommendations/user-recommendation-context.service';

/**
 * Venue-sync invariant coverage: a non-null tournament.venueId always has a
 * matching TournamentVenue row, and no flow here ever creates a Venue record.
 */
describe('TournamentsService venue sync', () => {
  let service: TournamentsService;
  let prisma: any;
  let activityFeedService: any;

  beforeEach(async () => {
    prisma = {
      tournament: {
        findUnique: jest.fn(),
        findFirst: jest.fn(),
        findMany: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
      },
      venue: {
        findUnique: jest.fn(),
        create: jest.fn(),
      },
      tournamentVenue: {
        findFirst: jest.fn(),
        findUnique: jest.fn(),
        findMany: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
        updateMany: jest.fn(),
        delete: jest.fn(),
        count: jest.fn().mockResolvedValue(0),
      },
      category: {
        count: jest.fn().mockResolvedValue(0),
      },
      categoryRegistration: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      tournamentCourt: {
        findMany: jest.fn().mockResolvedValue([]),
        aggregate: jest.fn().mockResolvedValue({ _max: { courtNumber: null } }),
        deleteMany: jest.fn(),
        createMany: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
      },
      // Interactive transactions run the callback against the same mock set.
      $transaction: jest.fn((cb: any) => cb(prisma)),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        TournamentsService,
        TournamentCommonService,
        TournamentDiscoveryService,
        TournamentQueryService,
        TournamentDuplicationService,
        TournamentVenuesService,
        TournamentParticipantsService,
        {
          provide: TournamentCancellationNotifierService,
          useValue: { prepare: jest.fn().mockResolvedValue(jest.fn()) },
        },
        { provide: TournamentPeopleNotifierService, useValue: {} },
        {
          provide: TournamentChangeNotifierService,
          useValue: { prepareDetails: jest.fn().mockResolvedValue(jest.fn()) },
        },
        { provide: PrismaService, useValue: prisma },
        {
          provide: TournamentAccessService,
          useValue: { assertHostOrAdmin: jest.fn() },
        },
        {
          provide: ScheduleService,
          useValue: { syncQueueForScheduleType: jest.fn() },
        },
        { provide: TournamentsGateway, useValue: { emit: jest.fn() } },
        { provide: FavoritesService, useValue: {} },
        {
          provide: ActivityFeedService,
          useValue: {
            postTournamentCreated: jest.fn(),
            postTournamentFinished: jest.fn(),
          },
        },
        {
          provide: PointsService,
          useValue: { awardTournamentPlacements: jest.fn() },
        },
        {
          provide: UserRecommendationContextService,
          useValue: { build: jest.fn().mockResolvedValue(null) },
        },
      ],
    }).compile();

    service = module.get(TournamentsService);
    activityFeedService = module.get(ActivityFeedService);
  });

  describe('findAll', () => {
    beforeEach(() => {
      prisma.tournament.findMany.mockResolvedValue([]);
    });

    it('combines public browse filters and interval-overlap dates', async () => {
      await service.findAll({
        keyword: 'Open',
        status: ['PREPARING', 'IN_PROGRESS'],
        sportType: ['BADMINTON'],
        city: 'Ho Chi Minh,Hanoi',
        district: 'District 1',
        dateFrom: '2026-07-17',
        dateTo: '2026-07-24',
        sortBy: 'startDate',
        sortOrder: 'asc',
        publishedOnly: true,
      });

      expect(prisma.tournament.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            isPublished: true,
            name: {
              contains: 'Open',
              mode: 'insensitive',
            },
            status: { in: ['PREPARING', 'IN_PROGRESS'] },
            sportType: { in: ['BADMINTON'] },
            startDate: { lte: new Date('2026-07-24T23:59:59.999Z') },
            endDate: { gte: new Date('2026-07-17T00:00:00.000Z') },
            AND: expect.arrayContaining([
              expect.objectContaining({ OR: expect.any(Array) }),
            ]),
          }),
          orderBy: { startDate: 'asc' },
        })
      );

      const call = prisma.tournament.findMany.mock.calls[0][0];
      expect(JSON.stringify(call.where.AND)).toContain('newCity');
      expect(JSON.stringify(call.where.AND)).toContain('tournamentVenues');
      expect(JSON.stringify(call.where.AND)).toContain('newDistrict');
    });

    it('short-circuits when an authenticated favorite filter has no matches', async () => {
      const getFavoritedTargetIds = jest.fn().mockResolvedValue([]);
      // findAll lives in TournamentDiscoveryService behind the facade.
      (service as any).discovery.favoritesService = { getFavoritedTargetIds };

      await expect(
        service.findAll({ favoriteOnly: true }, 'user-1')
      ).resolves.toEqual([]);

      expect(getFavoritedTargetIds).toHaveBeenCalledWith(
        'user-1',
        'TOURNAMENT'
      );
      expect(prisma.tournament.findMany).not.toHaveBeenCalled();
    });

    it('excludes expired PREPARING rows from public discovery as a cron fallback', async () => {
      await service.findAll({ publishedOnly: true, status: ['PREPARING'] });

      const where = prisma.tournament.findMany.mock.calls[0][0].where;
      expect(where.AND).toEqual(
        expect.arrayContaining([
          {
            OR: [
              { status: { not: 'PREPARING' } },
              { endDate: { gte: expect.any(Date) } },
            ],
          },
        ])
      );
    });

    it('rejects a date range whose start is after its end', async () => {
      await expect(
        service.findAll({
          dateFrom: '2026-07-24',
          dateTo: '2026-07-17',
        })
      ).rejects.toThrow('Start date cannot be after end date');

      expect(prisma.tournament.findMany).not.toHaveBeenCalled();
    });
  });

  describe('create', () => {
    const baseDto = {
      name: 'Test Cup',
      startDate: '2099-08-01',
      endDate: '2099-08-02',
    };

    beforeEach(() => {
      // uniqueSlug probes by slug (null = free); the final re-fetch is by id.
      prisma.tournament.findUnique.mockImplementation(({ where }: any) =>
        where.slug !== undefined
          ? Promise.resolve(null)
          : Promise.resolve({ id: 't1' })
      );
      prisma.tournament.create.mockImplementation(({ data }: any) =>
        Promise.resolve({ id: 't1', ...data })
      );
      prisma.tournamentVenue.create.mockResolvedValue({ id: 'tv1' });
    });

    it('links the venue and creates the TournamentVenue row when venueId is given', async () => {
      prisma.venue.findUnique.mockResolvedValue({ id: 'v1' });

      await service.create({ ...baseDto, venueId: 'v1' } as any, 'host-1');

      expect(prisma.tournament.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ venueId: 'v1' }),
        })
      );
      expect(prisma.tournamentVenue.create).toHaveBeenCalledWith({
        data: { tournamentId: 't1', venueId: 'v1', isPrimary: true },
      });
      expect(prisma.venue.create).not.toHaveBeenCalled();
    });

    it('404s on an unknown venueId', async () => {
      prisma.venue.findUnique.mockResolvedValue(null);

      await expect(
        service.create({ ...baseDto, venueId: 'nope' } as any, 'host-1')
      ).rejects.toThrow(NotFoundException);
      expect(prisma.tournament.create).not.toHaveBeenCalled();
    });

    it('resolves location.placeId to an existing venue (linked mode)', async () => {
      prisma.venue.findUnique.mockResolvedValue({ id: 'v9' });

      await service.create(
        {
          ...baseDto,
          location: { placeId: 'gp1', name: 'Be Badminton' },
        } as any,
        'host-1'
      );

      expect(prisma.venue.findUnique).toHaveBeenCalledWith({
        where: { placeId: 'gp1' },
      });
      expect(prisma.tournament.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ venueId: 'v9' }),
        })
      );
      expect(prisma.tournamentVenue.create).toHaveBeenCalledWith({
        data: { tournamentId: 't1', venueId: 'v9', isPrimary: true },
      });
      expect(prisma.venue.create).not.toHaveBeenCalled();
    });

    it('stores the location inline when the placeId matches no venue — never creates a Venue', async () => {
      prisma.venue.findUnique.mockResolvedValue(null);

      await service.create(
        {
          ...baseDto,
          location: {
            placeId: 'gp-unknown',
            name: 'Be Badminton',
            address: '123 Quang Trung',
            lat: 10.8,
            lng: 106.6,
            city: 'Ho Chi Minh',
          },
        } as any,
        'host-1'
      );

      expect(prisma.tournament.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ venueId: undefined }),
        })
      );
      expect(prisma.tournamentVenue.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          tournamentId: 't1',
          venueId: null,
          name: 'Be Badminton',
          placeId: 'gp-unknown',
          address: '123 Quang Trung',
          city: 'Ho Chi Minh',
        }),
      });
      expect(prisma.venue.create).not.toHaveBeenCalled();
    });

    it('creates no TournamentVenue when neither venueId nor location is given', async () => {
      await service.create(baseDto as any, 'host-1');

      expect(prisma.tournamentVenue.create).not.toHaveBeenCalled();
    });

    it('rejects creating a tournament whose start date is in the past', async () => {
      await expect(
        service.create(
          {
            name: 'Old Cup',
            startDate: '2000-01-01',
            endDate: '2000-01-02',
          } as any,
          'host-1'
        )
      ).rejects.toThrow('Start date cannot be in the past');

      expect(prisma.tournament.create).not.toHaveBeenCalled();
    });

    it('does not post to activity feed when creating a draft tournament', async () => {
      await service.create(baseDto as any, 'host-1');

      expect(activityFeedService.postTournamentCreated).not.toHaveBeenCalled();
    });
  });

  describe('update', () => {
    beforeEach(() => {
      prisma.tournament.findUnique.mockResolvedValue({
        id: 't1',
        hostId: 'host-1',
        isPublished: false,
        status: 'PREPARING',
      });
      prisma.tournament.update.mockResolvedValue({ id: 't1' });
      prisma.tournamentVenue.create.mockResolvedValue({ id: 'tv-new' });
    });

    it('upserts the TournamentVenue row when setting a new primary venue', async () => {
      prisma.venue.findUnique.mockResolvedValue({ id: 'v1' });
      prisma.tournamentVenue.findFirst.mockResolvedValue(null);

      await service.update('t1', { venueId: 'v1' } as any, 'host-1');

      expect(prisma.tournamentVenue.create).toHaveBeenCalledWith({
        data: { tournamentId: 't1', venueId: 'v1' },
      });
      expect(prisma.tournamentVenue.update).toHaveBeenCalledWith({
        where: { id: 'tv-new' },
        data: { isPrimary: true },
      });
    });

    it('does not duplicate an existing TournamentVenue row', async () => {
      prisma.venue.findUnique.mockResolvedValue({ id: 'v1' });
      prisma.tournamentVenue.findFirst.mockResolvedValue({ id: 'tv1' });

      await service.update('t1', { venueId: 'v1' } as any, 'host-1');

      expect(prisma.tournamentVenue.create).not.toHaveBeenCalled();
      expect(prisma.tournamentVenue.update).toHaveBeenCalledWith({
        where: { id: 'tv1' },
        data: { isPrimary: true },
      });
    });

    it('clears the pointer without touching TournamentVenue rows', async () => {
      await service.update('t1', { venueId: null } as any, 'host-1');

      expect(prisma.tournament.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ venueId: null }),
        })
      );
      expect(prisma.tournamentVenue.findFirst).not.toHaveBeenCalled();
      expect(prisma.tournamentVenue.create).not.toHaveBeenCalled();
      expect(prisma.tournamentVenue.delete).not.toHaveBeenCalled();
    });

    it('404s on an unknown venueId instead of hitting the FK', async () => {
      prisma.venue.findUnique.mockResolvedValue(null);

      await expect(
        service.update('t1', { venueId: 'nope' } as any, 'host-1')
      ).rejects.toThrow(NotFoundException);
      expect(prisma.tournament.update).not.toHaveBeenCalled();
    });

    it('allows a single-day tournament', async () => {
      prisma.tournament.findUnique.mockResolvedValue({
        id: 't1',
        hostId: 'host-1',
        isPublished: false,
        status: 'PREPARING',
        startDate: new Date('2099-09-01T00:00:00.000Z'),
        endDate: new Date('2099-09-02T00:00:00.000Z'),
      });

      await service.update(
        't1',
        {
          startDate: '2099-09-30T00:00:00.000Z',
          endDate: '2099-09-30T00:00:00.000Z',
        } as any,
        'host-1'
      );

      expect(prisma.tournament.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            startDate: new Date('2099-09-30T00:00:00.000Z'),
            endDate: new Date('2099-09-30T00:00:00.000Z'),
          }),
        })
      );
    });

    it('rejects an end date before the start date', async () => {
      prisma.tournament.findUnique.mockResolvedValue({
        id: 't1',
        hostId: 'host-1',
        isPublished: false,
        status: 'PREPARING',
        startDate: new Date('2026-09-01T00:00:00.000Z'),
        endDate: new Date('2026-09-02T00:00:00.000Z'),
      });

      await expect(
        service.update(
          't1',
          {
            startDate: '2026-09-30T00:00:00.000Z',
            endDate: '2026-09-29T00:00:00.000Z',
          } as any,
          'host-1'
        )
      ).rejects.toThrow('End date must not be before start date');

      expect(prisma.tournament.update).not.toHaveBeenCalled();
    });

    it('rejects changing the start date to a past Vietnam date', async () => {
      prisma.tournament.findUnique.mockResolvedValue({
        id: 't1',
        hostId: 'host-1',
        isPublished: false,
        status: 'PREPARING',
        startDate: new Date('2099-09-01T00:00:00.000Z'),
        endDate: new Date('2099-09-02T00:00:00.000Z'),
      });

      await expect(
        service.update(
          't1',
          { startDate: '2000-01-01T00:00:00.000Z' } as any,
          'host-1'
        )
      ).rejects.toThrow('Start date cannot be in the past');
    });

    it('rejects starting an expired tournament', async () => {
      prisma.tournament.findUnique.mockResolvedValue({
        id: 't1',
        hostId: 'host-1',
        isPublished: true,
        status: 'PREPARING',
        startDate: new Date('2000-01-01T00:00:00.000Z'),
        endDate: new Date('2000-01-02T00:00:00.000Z'),
      });

      await expect(
        service.update('t1', { status: 'IN_PROGRESS' } as any, 'host-1')
      ).rejects.toThrow(
        'Update the tournament dates before starting or restoring it'
      );
    });

    it('requires a category before publishing', async () => {
      prisma.tournament.findUnique.mockResolvedValue({
        id: 't1',
        hostId: 'host-1',
        venueId: 'v1',
        isPublished: false,
        status: 'PREPARING',
        startDate: new Date('2099-01-01T00:00:00.000Z'),
        endDate: new Date('2099-01-02T00:00:00.000Z'),
      });

      await expect(
        service.update('t1', { isPublished: true } as any, 'host-1')
      ).rejects.toThrow(
        'Add at least one category before publishing the tournament'
      );
    });

    it('announces the tournament on the newsfeed when published for the first time', async () => {
      prisma.category.count.mockResolvedValue(1);
      prisma.tournamentVenue.count.mockResolvedValue(1);
      prisma.tournament.findUnique.mockResolvedValue({
        id: 't1',
        slug: 'test-cup',
        name: 'Test Cup',
        hostId: 'host-1',
        venueId: 'v1',
        isPublished: false,
        status: 'PREPARING',
        sportType: 'BADMINTON',
        startDate: new Date('2099-01-01T00:00:00.000Z'),
        endDate: new Date('2099-01-02T00:00:00.000Z'),
        categories: [{ id: 'cat-1', registrationMode: 'INDIVIDUAL' }],
      });
      prisma.tournament.update.mockResolvedValue({
        id: 't1',
        slug: 'test-cup',
        name: 'Test Cup',
        host: { id: 'host-1' },
        venue: { name: 'Central Court' },
        tournamentVenues: [],
        coverPhoto: null,
        startDate: new Date('2099-01-01T00:00:00.000Z'),
        sportType: 'BADMINTON',
        isPublished: true,
      });

      await service.update('t1', { isPublished: true } as any, 'host-1');

      expect(activityFeedService.postTournamentCreated).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 't1',
          name: 'Test Cup',
          hostId: 'host-1',
        })
      );
    });
  });

  describe('addVenue (linked mode)', () => {
    beforeEach(() => {
      prisma.venue.findUnique.mockResolvedValue({ id: 'v1' });
      prisma.tournamentVenue.findFirst.mockResolvedValue(null);
      prisma.tournamentVenue.create.mockResolvedValue({
        id: 'tv1',
        venueId: 'v1',
      });
      prisma.tournamentVenue.findUnique.mockResolvedValue({
        id: 'tv1',
        venueId: 'v1',
      });
    });

    it('elects the first venue as the main location', async () => {
      prisma.tournament.findUnique.mockResolvedValue({
        id: 't1',
        venueId: null,
      });
      // 1) existing link lookup, 2) primary lookup, 3) setPrimaryVenue target
      prisma.tournamentVenue.findFirst
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ id: 'tv1', venueId: 'v1' });

      await service.addVenue('t1', { venueId: 'v1' });

      expect(prisma.tournamentVenue.update).toHaveBeenCalledWith({
        where: { id: 'tv1' },
        data: { isPrimary: true },
      });
      expect(prisma.tournament.update).toHaveBeenCalledWith({
        where: { id: 't1' },
        data: { venueId: 'v1' },
      });
    });

    it('leaves an existing main location alone', async () => {
      prisma.tournament.findUnique.mockResolvedValue({
        id: 't1',
        venueId: 'v0',
      });
      prisma.tournamentVenue.findFirst
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ id: 'tv0' });

      await service.addVenue('t1', { venueId: 'v1' });

      expect(prisma.tournamentVenue.update).not.toHaveBeenCalled();
      expect(prisma.tournament.update).not.toHaveBeenCalled();
    });

    it('upgrades an inline request to linked mode when the placeId matches a directory venue', async () => {
      prisma.tournament.findUnique.mockResolvedValue({
        id: 't1',
        venueId: null,
      });
      prisma.venue.findUnique.mockImplementation(({ where }: any) =>
        where.placeId === 'gp1'
          ? Promise.resolve({ id: 'v1' })
          : Promise.resolve(null)
      );
      prisma.tournamentVenue.findFirst
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ id: 'tv1', venueId: 'v1' });

      await service.addVenue('t1', {
        name: 'Be Badminton',
        placeId: 'gp1',
        address: '262/1 Quang Trung',
      });

      expect(prisma.tournamentVenue.create).toHaveBeenCalledWith({
        data: { tournamentId: 't1', venueId: 'v1' },
      });
      expect(prisma.tournament.update).toHaveBeenCalledWith({
        where: { id: 't1' },
        data: { venueId: 'v1' },
      });
    });

    it('diff-syncs courts: renames kept, deletes removed, creates new — never touches survivors', async () => {
      prisma.tournament.findUnique.mockResolvedValue({
        id: 't1',
        venueId: 'v1',
      });
      prisma.tournamentVenue.findFirst.mockResolvedValue({
        id: 'tv1',
        venueId: 'v1',
      });
      prisma.tournamentCourt.findMany.mockResolvedValue([
        { id: 'c1', courtNumber: 1, courtName: 'Sân 1' },
        { id: 'c2', courtNumber: 2, courtName: 'Sân 2' },
        { id: 'c3', courtNumber: 3, courtName: 'Sân 3' },
      ]);
      prisma.tournamentCourt.aggregate.mockResolvedValue({
        _max: { courtNumber: 3 },
      });

      // Keep c1 unchanged, rename c2, drop c3, add one new court.
      await service.addVenue('t1', {
        venueId: 'v1',
        courts: [
          { id: 'c1', courtNumber: 1, courtName: 'Sân 1' },
          { id: 'c2', courtNumber: 2, courtName: 'Sân VIP' },
          { courtNumber: 4, courtName: 'Sân 4' },
        ],
      });

      expect(prisma.tournamentCourt.deleteMany).toHaveBeenCalledWith({
        where: { id: { in: ['c3'] } },
      });
      expect(prisma.tournamentCourt.update).toHaveBeenCalledTimes(1);
      expect(prisma.tournamentCourt.update).toHaveBeenCalledWith({
        where: { id: 'c2' },
        data: { courtName: 'Sân VIP' },
      });
      expect(prisma.tournamentCourt.createMany).toHaveBeenCalledWith({
        data: [
          {
            tournamentId: 't1',
            tournamentVenueId: 'tv1',
            courtNumber: 4,
            courtName: 'Sân 4',
          },
        ],
      });
    });

    it('does not delete anything when all existing courts are kept', async () => {
      prisma.tournament.findUnique.mockResolvedValue({
        id: 't1',
        venueId: 'v1',
      });
      prisma.tournamentVenue.findFirst.mockResolvedValue({
        id: 'tv1',
        venueId: 'v1',
      });
      prisma.tournamentCourt.findMany.mockResolvedValue([
        { id: 'c1', courtNumber: 1, courtName: 'Sân 1' },
      ]);

      await service.addVenue('t1', {
        venueId: 'v1',
        courts: [{ id: 'c1', courtNumber: 1, courtName: 'Sân 1' }],
      });

      expect(prisma.tournamentCourt.deleteMany).not.toHaveBeenCalled();
      expect(prisma.tournamentCourt.update).not.toHaveBeenCalled();
      expect(prisma.tournamentCourt.createMany).not.toHaveBeenCalled();
    });

    it('stores inline when the placeId matches no directory venue', async () => {
      prisma.tournament.findUnique.mockResolvedValue({
        id: 't1',
        venueId: null,
      });
      prisma.venue.findUnique.mockResolvedValue(null);
      prisma.tournamentVenue.create.mockResolvedValue({
        id: 'tv-inline',
        venueId: null,
      });
      prisma.tournamentVenue.findFirst
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ id: 'tv-inline', venueId: null });

      await service.addVenue('t1', {
        name: 'Loca Badminton Club',
        placeId: 'gp-unknown',
        address: '127 Lê Lợi',
      });

      expect(prisma.tournamentVenue.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          tournamentId: 't1',
          venueId: null,
          name: 'Loca Badminton Club',
          placeId: 'gp-unknown',
        }),
      });
      // An inline main location clears the directory pointer.
      expect(prisma.tournament.update).toHaveBeenCalledWith({
        where: { id: 't1' },
        data: { venueId: null },
      });
    });
  });

  describe('setPrimaryVenue', () => {
    it('promotes an inline venue and clears the directory pointer', async () => {
      prisma.tournamentVenue.findFirst.mockResolvedValue({
        id: 'tv2',
        venueId: null,
      });

      await service.setPrimaryVenue('t1', 'tv2');

      expect(prisma.tournamentVenue.updateMany).toHaveBeenCalledWith({
        where: { tournamentId: 't1', isPrimary: true, id: { not: 'tv2' } },
        data: { isPrimary: false },
      });
      expect(prisma.tournamentVenue.update).toHaveBeenCalledWith({
        where: { id: 'tv2' },
        data: { isPrimary: true },
      });
      expect(prisma.tournament.update).toHaveBeenCalledWith({
        where: { id: 't1' },
        data: { venueId: null },
      });
    });

    it('404s on a venue that belongs to another tournament', async () => {
      prisma.tournamentVenue.findFirst.mockResolvedValue(null);

      await expect(service.setPrimaryVenue('t1', 'tv-x')).rejects.toThrow(
        NotFoundException
      );
      expect(prisma.tournament.update).not.toHaveBeenCalled();
    });
  });

  describe('removeVenue', () => {
    beforeEach(() => {
      prisma.tournamentVenue.delete.mockResolvedValue({});
      prisma.tournamentCourt.deleteMany.mockResolvedValue({});
    });

    it('promotes the oldest remaining venue when the main location is removed', async () => {
      prisma.tournament.findUnique.mockResolvedValue({
        id: 't1',
        venueId: 'v1',
      });
      prisma.tournamentVenue.findFirst
        .mockResolvedValueOnce({ id: 'tv1', venueId: 'v1', isPrimary: true }) // row being removed
        .mockResolvedValueOnce({ id: 'tv2' }) // oldest remaining row
        .mockResolvedValueOnce({ id: 'tv2', venueId: 'v2' }); // setPrimaryVenue target

      await service.removeVenue('t1', 'v1');

      expect(prisma.tournament.update).toHaveBeenCalledWith({
        where: { id: 't1' },
        data: { venueId: 'v2' },
      });
    });

    it('clears the pointer when no venue remains', async () => {
      prisma.tournament.findUnique.mockResolvedValue({
        id: 't1',
        venueId: 'v1',
      });
      prisma.tournamentVenue.findFirst
        .mockResolvedValueOnce({ id: 'tv1', venueId: 'v1', isPrimary: true })
        .mockResolvedValueOnce(null);

      await service.removeVenue('t1', 'v1');

      expect(prisma.tournament.update).toHaveBeenCalledWith({
        where: { id: 't1' },
        data: { venueId: null },
      });
    });

    it('does not touch the pointer when removing a non-primary venue', async () => {
      prisma.tournament.findUnique.mockResolvedValue({
        id: 't1',
        venueId: 'v1',
      });
      prisma.tournamentVenue.findFirst.mockResolvedValueOnce({
        id: 'tv2',
        venueId: 'v2',
        isPrimary: false,
      });

      await service.removeVenue('t1', 'v2');

      expect(prisma.tournament.update).not.toHaveBeenCalled();
    });
  });

  describe('duplicateTournament', () => {
    const dto = {
      name: 'Copy Cup',
      startDate: '2099-09-01',
      endDate: '2099-09-02',
      copy: { format: true, schedule: false, teams: false, venues: true },
    };

    beforeEach(() => {
      prisma.tournament.findUnique.mockImplementation(({ where }: any) => {
        if (where.slug !== undefined) return Promise.resolve(null);
        return Promise.resolve({
          id: 'src1',
          hostId: 'host-1',
          venueId: 'v1',
          sportType: 'BADMINTON',
          scheduleType: null,
          coverPhoto: null,
          coverPhotoPublicId: null,
          youtubeVideoUrls: [],
          categories: [],
          tournamentVenues: [
            {
              id: 'tv1',
              venueId: 'v1',
              isPrimary: true,
              name: null,
              acronym: null,
              placeId: null,
              address: null,
              lat: null,
              lng: null,
              district: null,
              city: null,
            },
            {
              id: 'tv2',
              venueId: null,
              isPrimary: false,
              name: 'Inline Court',
              acronym: 'IC',
              placeId: 'gp2',
              address: '456 Street',
              lat: 10.1,
              lng: 106.1,
              district: 'Go Vap',
              city: 'HCMC',
            },
          ],
          courts: [],
          players: [],
          pairs: [],
          scheduleConfig: null,
        });
      });
      prisma.tournament.create.mockImplementation(({ data }: any) =>
        Promise.resolve({ id: 'nt1', ...data })
      );
      prisma.tournamentVenue.create.mockImplementation(({ data }: any) =>
        Promise.resolve({ id: `n-${data.venueId ?? 'inline'}`, ...data })
      );
      // Invariant check after the copy loop finds the already-copied row.
      prisma.tournamentVenue.findFirst.mockResolvedValue({ id: 'n-v1' });
      jest
        .spyOn((service as any).query, 'findOne')
        .mockResolvedValue({ id: 'nt1' } as any);
    });

    it('carries the primary venueId and copies inline fields when copying venues', async () => {
      await service.duplicateTournament('src1', dto as any, 'host-1', 'HOST');

      expect(prisma.tournament.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ venueId: 'v1' }),
        })
      );
      expect(prisma.tournamentVenue.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            tournamentId: 'nt1',
            venueId: null,
            isPrimary: false,
            name: 'Inline Court',
            acronym: 'IC',
            placeId: 'gp2',
            address: '456 Street',
            district: 'Go Vap',
            city: 'HCMC',
          }),
        })
      );
    });

    it('drops the primary pointer when venues are not copied', async () => {
      await service.duplicateTournament(
        'src1',
        { ...dto, copy: { ...dto.copy, venues: false } } as any,
        'host-1',
        'HOST'
      );

      expect(prisma.tournament.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ venueId: null }),
        })
      );
      expect(prisma.tournamentVenue.create).not.toHaveBeenCalled();
    });
  });
});
