import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { CategoriesService } from './categories.service';
import { CATEGORY_SERVICE_PROVIDERS } from './categories.providers';
import { PrismaService } from '../prisma/prisma.service';
import {
  TournamentsGateway,
  TournamentEventType,
} from '../tournaments/realtime/tournaments.gateway';
import { TournamentAccessService } from '../common/tournament-access/tournament-access.service';
import { ScheduleService } from '../tournaments/services/schedule.service';
import { TournamentChangeNotifierService } from '../tournaments/services/tournament-change-notifier.service';
import { TournamentPeopleNotifierService } from '../tournaments/services/tournament-people-notifier.service';
import { PointsService } from '../points/points.service';

/**
 * Characterization specs for live scoring: what gets persisted (sets, point
 * log, totals, serve state, optimistic-lock version) and what gets broadcast.
 */

type Row = Record<string, unknown>;
type Log = Array<{ side: 1 | 2; setNumber: number }>;

const UPDATED_AT = new Date('2026-05-01T10:00:00Z');

function makeMatch(overrides: Row = {}, categoryOverrides: Row = {}): Row {
  const { sportType = 'BADMINTON', ...category } = categoryOverrides;
  return {
    id: 'm1',
    categoryId: 'cat-1',
    round: 'GROUP',
    groupId: 'g1',
    matchNumber: 7,
    status: 'IN_PROGRESS',
    score: null,
    sets: null,
    pointLog: null,
    winnerId: null,
    isDraw: false,
    matchFormat: null,
    pointsToWin: null,
    winByTwo: null,
    pointCap: null,
    scoreVersion: 3,
    servingSide: null,
    serverNumber: null,
    startTime: null,
    endTime: null,
    estimatedEndTime: null,
    updatedAt: UPDATED_AT,
    courtId: null,
    court: null,
    group: null,
    referee: { id: 'ump-1', name: 'Ref', userId: 'referee-user' },
    participants: [1, 2].map((position) => ({
      position,
      categoryRegistrationId: `r${position}`,
      categoryRegistration: {
        id: `r${position}`,
        player: { name: `Player ${position}` },
        pair: null,
      },
    })),
    category: {
      id: 'cat-1',
      name: 'MS',
      tournamentId: 'tour-1',
      type: 'MENS_SINGLE',
      teamSize: 1,
      matchFormat: 'BEST_OF_3',
      pointsToWin: 21,
      winByTwo: true,
      pointCap: 30,
      knockoutPointsToWin: null,
      knockoutWinByTwo: null,
      knockoutPointCap: null,
      finalPointsToWin: null,
      finalWinByTwo: null,
      finalPointCap: null,
      tournament: { hostId: 'host-1', sportType },
      ...category,
    },
    ...overrides,
  };
}

const log = (...sides: Array<1 | 2>): Log =>
  sides.map((side) => ({ side, setNumber: 1 }));

/** A one-row match store: reads return the latest state, writes mutate it. */
function makePrisma(initial: Row) {
  let current: Row = initial;
  const apply = (data: Row) => {
    const next: Row = { ...current };
    for (const [key, value] of Object.entries(data)) {
      next[key] =
        value && typeof value === 'object' && 'increment' in value
          ? (current[key] as number) +
            (value as { increment: number }).increment
          : value;
    }
    current = next;
  };
  return {
    get current() {
      return current;
    },
    categoryMatch: {
      findUnique: jest.fn(() => Promise.resolve({ ...current })),
      updateMany: jest.fn((args: { where: Row; data: Row }) => {
        if (args.where.scoreVersion !== current.scoreVersion) {
          return Promise.resolve({ count: 0 });
        }
        apply(args.data);
        return Promise.resolve({ count: 1 });
      }),
      update: jest.fn((args: { where: Row; data: Row }) => {
        apply(args.data);
        return Promise.resolve({ ...current });
      }),
    },
  };
}

async function setup(match: Row, hasManageAccess = true) {
  const prisma = makePrisma(match);
  const gateway = { notifyTournamentEvent: jest.fn() };
  const access = {
    assertManageAccess: jest.fn().mockResolvedValue(undefined),
    hasManageAccess: jest.fn().mockResolvedValue(hasManageAccess),
  };
  const moduleRef = await Test.createTestingModule({
    providers: [
      ...CATEGORY_SERVICE_PROVIDERS,
      { provide: PrismaService, useValue: prisma },
      { provide: TournamentsGateway, useValue: gateway },
      { provide: TournamentAccessService, useValue: access },
      { provide: ScheduleService, useValue: {} },
      { provide: TournamentChangeNotifierService, useValue: {} },
      { provide: TournamentPeopleNotifierService, useValue: {} },
      { provide: PointsService, useValue: {} },
    ],
  }).compile();
  return {
    service: moduleRef.get(CategoriesService),
    prisma,
    gateway,
    access,
  };
}

describe('CategoriesService live scoring (characterization)', () => {
  describe('updateMatchScore', () => {
    it('adds a point, bumps scoreVersion and broadcasts with the client echo', async () => {
      const { service, prisma, gateway } = await setup(makeMatch());

      const result = await service.updateMatchScore(
        'm1',
        { side: 1, delta: 1, clientId: 'c1', seq: 7 },
        'host-1'
      );

      expect(prisma.categoryMatch.updateMany).toHaveBeenCalledWith({
        where: { id: 'm1', scoreVersion: 3 },
        data: {
          sets: [{ setNumber: 1, player1Score: 1, player2Score: 0 }],
          pointLog: [{ side: 1, setNumber: 1 }],
          score: '1-0',
          player1Score: 1,
          player2Score: 0,
          player3Score: null,
          player4Score: null,
          scoreVersion: { increment: 1 },
        },
      });
      expect(prisma.current.scoreVersion).toBe(4);
      expect(result).toMatchObject({ id: 'm1', score: '1-0' });
      expect(gateway.notifyTournamentEvent).toHaveBeenCalledTimes(1);
      expect(gateway.notifyTournamentEvent).toHaveBeenCalledWith(
        'tour-1',
        TournamentEventType.TOURNAMENT_MATCH_SCORE_UPDATED,
        {
          match: expect.objectContaining({
            matchId: 'm1',
            tournamentId: 'tour-1',
            score: '1-0',
            currentSet: { setNumber: 1, side1: 1, side2: 0 },
            servingSide: null,
            serverNumber: null,
          }) as unknown,
          clientId: 'c1',
          seq: 7,
        }
      );
    });

    it('a -1 correction drops only the latest point of that side', async () => {
      const { service, prisma } = await setup(
        makeMatch({
          pointLog: log(1, 2, 1, 2, 1),
          sets: [{ setNumber: 1, player1Score: 3, player2Score: 2 }],
        })
      );

      await service.updateMatchScore('m1', { side: 2, delta: -1 }, 'host-1');

      expect(prisma.current.pointLog).toEqual(log(1, 2, 1, 1));
      expect(prisma.current.sets).toEqual([
        { setNumber: 1, player1Score: 3, player2Score: 1 },
      ]);
      expect(prisma.current.score).toBe('3-1');
    });

    it('records the landing set of a point that opens a new set', async () => {
      const sets = [
        { setNumber: 1, player1Score: 21, player2Score: 0 },
        { setNumber: 2, player1Score: 0, player2Score: 0 },
      ];
      const { service, prisma } = await setup(
        makeMatch({ sets, pointLog: Array(21).fill({ side: 1, setNumber: 1 }) })
      );

      await service.updateMatchScore('m1', { side: 2, delta: 1 }, 'host-1');

      const pointLog = prisma.current.pointLog as Log;
      expect(pointLog).toHaveLength(22);
      expect(pointLog[21]).toEqual({ side: 2, setNumber: 2 });
      expect(prisma.current.score).toBe('21-0, 0-1');
      expect(prisma.current.player1Score).toBe(21);
      expect(prisma.current.player2Score).toBe(1);
    });

    it('uses final-stage rules for the F round and the category format', async () => {
      const { service, prisma } = await setup(
        makeMatch(
          {
            round: 'F',
            groupId: null,
            pointLog: Array(10).fill({ side: 1, setNumber: 1 }),
          },
          {
            matchFormat: 'BEST_OF_1',
            knockoutPointsToWin: 15,
            finalPointsToWin: 11,
            finalWinByTwo: false,
          }
        )
      );

      await service.updateMatchScore('m1', { side: 1, delta: 1 }, 'host-1');

      // 11-0 ends a BEST_OF_1 final: no new set is opened.
      expect(prisma.current.sets).toEqual([
        { setNumber: 1, player1Score: 11, player2Score: 0 },
      ]);

      await expect(
        service.updateMatchScore('m1', { side: 2, delta: 1 }, 'host-1')
      ).rejects.toThrow(
        new BadRequestException(
          'Match is already decided. End the match or undo a point.'
        )
      );
    });

    it('lets match-level rule overrides win over the category', async () => {
      const { service, prisma } = await setup(
        makeMatch({
          round: 'QF',
          groupId: null,
          pointsToWin: 3,
          winByTwo: false,
          pointLog: log(1, 1),
        })
      );

      await service.updateMatchScore('m1', { side: 1, delta: 1 }, 'host-1');

      expect(prisma.current.sets).toEqual([
        { setNumber: 1, player1Score: 3, player2Score: 0 },
        { setNumber: 2, player1Score: 0, player2Score: 0 },
      ]);
    });

    it('persists derived serve state for pickleball doubles', async () => {
      const { service, prisma, gateway } = await setup(
        makeMatch(
          { servingSide: 1, serverNumber: 2 },
          {
            type: 'MENS_DOUBLE',
            teamSize: 2,
            sportType: 'PICKLEBALL',
            pointsToWin: 11,
          }
        )
      );

      await service.updateMatchScore('m1', { side: 2, delta: 1 }, 'host-1');

      expect(prisma.categoryMatch.updateMany).toHaveBeenCalledWith({
        where: { id: 'm1', scoreVersion: 3 },
        data: expect.objectContaining({
          sets: [
            {
              setNumber: 1,
              player1Score: 0,
              player2Score: 1,
              player3Score: 0,
              player4Score: 1,
            },
          ],
          player1Score: 0,
          player2Score: 1,
          player3Score: 0,
          player4Score: 1,
          servingSide: 2,
          serverNumber: 1,
        }) as unknown,
      });
      expect(gateway.notifyTournamentEvent).toHaveBeenCalledWith(
        'tour-1',
        TournamentEventType.TOURNAMENT_MATCH_SCORE_UPDATED,
        expect.objectContaining({
          match: expect.objectContaining({
            isDoubles: true,
            servingSide: 2,
            serverNumber: 1,
          }) as unknown,
        })
      );
    });

    it('rejects scoring outside IN_PROGRESS', async () => {
      const { service, prisma } = await setup(
        makeMatch({ status: 'SCHEDULED' })
      );
      await expect(
        service.updateMatchScore('m1', { side: 1, delta: 1 }, 'host-1')
      ).rejects.toThrow(
        new BadRequestException(
          'Score can only be updated while the match is in progress'
        )
      );
      expect(prisma.categoryMatch.updateMany).not.toHaveBeenCalled();
    });

    it('reports a concurrent write as a conflict and broadcasts nothing', async () => {
      const { service, prisma, gateway } = await setup(makeMatch());
      prisma.categoryMatch.updateMany.mockResolvedValueOnce({ count: 0 });
      await expect(
        service.updateMatchScore('m1', { side: 1, delta: 1 }, 'host-1')
      ).rejects.toThrow(
        new ConflictException('Score changed concurrently, please retry')
      );
      expect(gateway.notifyTournamentEvent).not.toHaveBeenCalled();
    });

    it('authorizes the assigned referee, admins and managers, and nobody else', async () => {
      const referee = await setup(makeMatch(), false);
      await referee.service.updateMatchScore(
        'm1',
        { side: 1, delta: 1 },
        'referee-user'
      );
      expect(referee.access.hasManageAccess).not.toHaveBeenCalled();

      const admin = await setup(makeMatch(), false);
      await admin.service.updateMatchScore(
        'm1',
        { side: 1, delta: 1 },
        'someone',
        'ADMIN'
      );
      expect(admin.access.hasManageAccess).not.toHaveBeenCalled();

      const manager = await setup(makeMatch(), true);
      await manager.service.updateMatchScore(
        'm1',
        { side: 1, delta: 1 },
        'manager-user'
      );
      expect(manager.access.hasManageAccess).toHaveBeenCalledWith({
        tournamentId: 'tour-1',
        hostId: 'host-1',
        userId: 'manager-user',
        role: undefined,
        scope: 'RESULTS',
      });

      const stranger = await setup(makeMatch(), false);
      await expect(
        stranger.service.updateMatchScore(
          'm1',
          { side: 1, delta: 1 },
          'stranger'
        )
      ).rejects.toThrow(
        new ForbiddenException('You are not authorized to score this match')
      );
    });
  });

  describe('undoLastPoint', () => {
    it('removes the most recent point of either side', async () => {
      const { service, prisma, gateway } = await setup(
        makeMatch({
          pointLog: log(1, 1, 2),
          sets: [{ setNumber: 1, player1Score: 2, player2Score: 1 }],
        })
      );

      await service.undoLastPoint('m1', 'host-1');

      expect(prisma.current.pointLog).toEqual(log(1, 1));
      expect(prisma.current.score).toBe('2-0');
      expect(prisma.current.scoreVersion).toBe(4);
      expect(gateway.notifyTournamentEvent).toHaveBeenCalledWith(
        'tour-1',
        TournamentEventType.TOURNAMENT_MATCH_SCORE_UPDATED,
        { match: expect.objectContaining({ score: '2-0' }) as unknown }
      );
    });

    it('returns the match untouched when there is nothing to undo', async () => {
      const match = makeMatch({ pointLog: [] });
      const { service, prisma, gateway } = await setup(match);

      const result = await service.undoLastPoint('m1', 'host-1');

      expect(result).toEqual(match);
      expect(prisma.categoryMatch.updateMany).not.toHaveBeenCalled();
      expect(gateway.notifyTournamentEvent).not.toHaveBeenCalled();
    });

    it('rejects undo outside IN_PROGRESS', async () => {
      const { service } = await setup(makeMatch({ status: 'FINISHED' }));
      await expect(service.undoLastPoint('m1', 'host-1')).rejects.toThrow(
        BadRequestException
      );
    });
  });

  describe('updateSetScore', () => {
    it('rewrites the target set by synthesising an interleaved log', async () => {
      const { service, prisma } = await setup(
        makeMatch({
          pointLog: log(1, 1, 2),
          sets: [{ setNumber: 1, player1Score: 2, player2Score: 1 }],
        })
      );

      await service.updateSetScore(
        'm1',
        1,
        { player1Score: 10, player2Score: 8, clientId: 'c9', seq: 2 },
        'host-1'
      );

      expect(prisma.current.sets).toEqual([
        { setNumber: 1, player1Score: 10, player2Score: 8 },
      ]);
      expect(prisma.current.pointLog).toEqual([
        ...log(...(Array(8).fill([1, 2]) as Array<[1, 2]>).flat()),
        ...log(1, 1),
      ]);
    });

    it('validates the set number and score bounds', async () => {
      const { service } = await setup(
        makeMatch({
          sets: [{ setNumber: 1, player1Score: 2, player2Score: 1 }],
        })
      );
      await expect(
        service.updateSetScore(
          'm1',
          2,
          { player1Score: 1, player2Score: 0 },
          'host-1'
        )
      ).rejects.toThrow(
        new BadRequestException('setNumber must be between 1 and 1')
      );
      await expect(
        service.updateSetScore(
          'm1',
          1,
          { player1Score: 31, player2Score: 0 },
          'host-1'
        )
      ).rejects.toThrow(
        new BadRequestException('Scores cannot exceed cap (30)')
      );
    });
  });

  describe('updatePickleballServe', () => {
    it('stores and broadcasts the serve for pickleball doubles', async () => {
      const { service, prisma, gateway } = await setup(
        makeMatch({}, { type: 'MIXED_DOUBLE', sportType: 'PICKLEBALL' })
      );

      await service.updatePickleballServe(
        'm1',
        { servingSide: 2, serverNumber: 2, clientId: 'c3', seq: 11 },
        'host-1'
      );

      expect(prisma.categoryMatch.update).toHaveBeenCalledWith({
        where: { id: 'm1' },
        data: { servingSide: 2, serverNumber: 2 },
      });
      expect(gateway.notifyTournamentEvent).toHaveBeenCalledWith(
        'tour-1',
        TournamentEventType.TOURNAMENT_MATCH_SCORE_UPDATED,
        expect.objectContaining({ clientId: 'c3', seq: 11 })
      );
    });

    it('rejects badminton and singles matches', async () => {
      const badminton = await setup(makeMatch({}, { type: 'MENS_DOUBLE' }));
      await expect(
        badminton.service.updatePickleballServe(
          'm1',
          { servingSide: 1, serverNumber: 1 },
          'host-1'
        )
      ).rejects.toThrow(
        new BadRequestException(
          'Serve tracking is only available for pickleball matches'
        )
      );
      const singles = await setup(makeMatch({}, { sportType: 'PICKLEBALL' }));
      await expect(
        singles.service.updatePickleballServe(
          'm1',
          { servingSide: 1, serverNumber: 1 },
          'host-1'
        )
      ).rejects.toThrow(
        new BadRequestException(
          'Serve tracking is only available for doubles matches'
        )
      );
    });
  });
});
