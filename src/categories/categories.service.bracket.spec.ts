import { BadRequestException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { CategoriesService } from './categories.service';
import { CATEGORY_SERVICE_PROVIDERS } from './categories.providers';
import { PrismaService } from '../prisma/prisma.service';
import { TournamentsGateway } from '../tournaments/realtime/tournaments.gateway';
import { TournamentAccessService } from '../common/tournament-access/tournament-access.service';
import { ScheduleService } from '../tournaments/services/schedule.service';
import { TournamentChangeNotifierService } from '../tournaments/services/tournament-change-notifier.service';
import { TournamentPeopleNotifierService } from '../tournaments/services/tournament-people-notifier.service';
import { PointsService } from '../points/points.service';
import { FakeCategoryDb, Row } from './testing/fake-category-db';

/**
 * Characterization specs for bracket generation. They pin the bracket the
 * service builds today (round labels, seeding, BYE handling, numbering,
 * formats, routing) so it survives the service split unchanged. Assertions run
 * on the resulting rows, not on individual Prisma calls.
 */

async function buildService(db: FakeCategoryDb) {
  const moduleRef = await Test.createTestingModule({
    providers: [
      ...CATEGORY_SERVICE_PROVIDERS,
      { provide: PrismaService, useValue: db },
      {
        provide: TournamentsGateway,
        useValue: { notifyTournamentEvent: jest.fn() },
      },
      {
        provide: TournamentAccessService,
        useValue: {
          assertManageAccess: jest.fn().mockResolvedValue(undefined),
          hasManageAccess: jest.fn().mockResolvedValue(true),
        },
      },
      { provide: ScheduleService, useValue: {} },
      { provide: TournamentChangeNotifierService, useValue: {} },
      { provide: TournamentPeopleNotifierService, useValue: {} },
      { provide: PointsService, useValue: {} },
    ],
  }).compile();
  return moduleRef.get(CategoriesService);
}

const sortByPosition = (a: Row, b: Row) =>
  (a.position as number) - (b.position as number);

/** One line per elimination match, ordered by match number. */
function bracketOf(db: FakeCategoryDb, categoryId: string): string[] {
  const numberOf = (id: unknown) =>
    db.matches.find((m) => m.id === id)?.matchNumber as number | undefined;
  const route = (label: string, id: unknown, slot: unknown) =>
    id ? ` ${label}=#${numberOf(id)}/${slot as number}` : '';
  return db.matches
    .filter((m) => m.categoryId === categoryId && m.round !== 'GROUP')
    .sort((a, b) => (a.matchNumber as number) - (b.matchNumber as number))
    .map((m) => {
      const slots = db.participants
        .filter((p) => p.matchId === m.id)
        .sort(sortByPosition)
        .map(
          (p) => `${p.position as number}:${p.categoryRegistrationId as string}`
        )
        .join(',');
      return [
        `#${m.matchNumber as number} ${m.round as string} ${m.status as string} ${m.matchFormat as string}`,
        m.bracketType ? ` ${m.bracketType as string}` : '',
        m.score ? ` score=${m.score as string}` : '',
        m.winnerId ? ` winner=${m.winnerId as string}` : '',
        m.courtId ? ` court=${m.courtId as string}` : '',
        ` [${slots}]`,
        route('win', m.winnerNextMatchId, m.winnerNextSlot),
        route('lose', m.loserNextMatchId, m.loserNextSlot),
      ].join('');
    });
}

const summary = (matches: Array<Record<string, unknown>>) =>
  matches.map((m) => ({
    no: m.matchNumber,
    participants: (m.participants as unknown[]).length,
    hasCourtKey: 'court' in m,
  }));

/** Category with 2–3 round-robin groups whose standings are unambiguous. */
function seedRoundRobinCategory(
  db: FakeCategoryDb,
  category: Row,
  groups: string[][]
) {
  const cat = db.addCategory(category);
  const catId = cat.id as string;
  let matchNumber = 1;
  groups.forEach((regIds, gi) => {
    regIds.forEach((id) => db.addRegistration(catId, id));
    const group = db.addGroup(catId, gi + 1, regIds);
    // Earlier entrants beat later ones → ranks follow the listed order.
    for (let i = 0; i < regIds.length; i++) {
      for (let j = i + 1; j < regIds.length; j++) {
        db.addGroupResult(
          catId,
          group.id as string,
          matchNumber++,
          regIds[i],
          regIds[j]
        );
      }
    }
  });
  return catId;
}

describe('CategoriesService bracket generation (characterization)', () => {
  let db: FakeCategoryDb;
  let service: CategoriesService;

  beforeEach(async () => {
    db = new FakeCategoryDb();
    service = await buildService(db);
  });

  describe('completeGroupStage — ROUND_ROBIN_TO_SE', () => {
    it('interleaves group winners, keeps BYE placeholders for short groups and regenerates when no shells exist', async () => {
      const catId = seedRoundRobinCategory(
        db,
        {
          format: 'ROUND_ROBIN_TO_SE',
          hasGroupStage: false, // stale flag: the format alone must route here
          winnersPerGroup: 2,
          thirdPlaceMatch: true,
          matchFormat: 'BEST_OF_1',
          eliminationMatchFormat: 'BEST_OF_3',
          formatConfig: { roundFormats: { F: 'BEST_OF_5', SF: 'BOGUS' } },
        },
        [['a1', 'a2', 'a3'], ['b1', 'b2', 'b3'], ['c1']]
      );
      // Numbering is tournament-wide and read after the stale bracket is wiped.
      const sibling = db.addCategory({ format: 'ROUND_ROBIN' });
      db.addMatch({
        categoryId: sibling.id,
        round: 'GROUP',
        matchNumber: 20,
      });
      db.addMatch({ categoryId: catId, round: 'R16', matchNumber: 50 });

      const result = await service.completeGroupStage(catId, 'host-1');

      expect(bracketOf(db, catId)).toEqual([
        '#21 QF FINISHED BEST_OF_3 score=BYE winner=a1 [1:a1]',
        '#22 QF SCHEDULED BEST_OF_3 [1:a2,2:b2]',
        '#23 QF FINISHED BEST_OF_3 score=BYE winner=b1 [1:b1]',
        '#24 QF FINISHED BEST_OF_3 score=BYE winner=c1 [1:c1]',
        '#25 SF SCHEDULED BEST_OF_3 [1:a1]',
        '#26 SF SCHEDULED BEST_OF_3 [1:b1,2:c1]',
        '#27 F SCHEDULED BEST_OF_5 []',
        '#28 3RD SCHEDULED BEST_OF_3 []',
      ]);
      // Response: the matches as created (later rounds before BYE advancement).
      expect(summary(result as Array<Record<string, unknown>>)).toEqual([
        { no: 21, participants: 1, hasCourtKey: true },
        { no: 22, participants: 2, hasCourtKey: true },
        { no: 23, participants: 1, hasCourtKey: true },
        { no: 24, participants: 1, hasCourtKey: true },
        { no: 25, participants: 0, hasCourtKey: true },
        { no: 26, participants: 0, hasCourtKey: true },
        { no: 27, participants: 0, hasCourtKey: true },
        { no: 28, participants: 0, hasCourtKey: true },
      ]);
      // Group matches are untouched.
      expect(
        db.matches.filter((m) => m.categoryId === catId && m.round === 'GROUP')
      ).toHaveLength(6);
    });

    it('fills pre-created shells in place, preserving ids and court assignments', async () => {
      const catId = seedRoundRobinCategory(
        db,
        {
          format: 'ROUND_ROBIN_TO_SE',
          hasGroupStage: true,
          winnersPerGroup: null, // defaults to 2
          matchFormat: 'BEST_OF_1',
        },
        [['a1', 'a2', 'a3'], ['b1']]
      );
      await service.ensureEliminationShells(catId);
      expect(bracketOf(db, catId)).toEqual([
        '#4 SF SCHEDULED BEST_OF_1 []',
        '#5 SF SCHEDULED BEST_OF_1 []',
        '#6 F SCHEDULED BEST_OF_1 []',
      ]);
      const shellIds = db.matches
        .filter((m) => m.round !== 'GROUP')
        .map((m) => m.id);
      const sf2 = db.matches.find((m) => m.matchNumber === 5)!;
      sf2.courtId = 'court-7';

      const result = await service.completeGroupStage(catId, 'host-1');

      expect(bracketOf(db, catId)).toEqual([
        '#4 SF FINISHED BEST_OF_1 score=BYE winner=a1 [1:a1]',
        '#5 SF SCHEDULED BEST_OF_1 court=court-7 [1:b1,2:a2]',
        '#6 F SCHEDULED BEST_OF_1 [1:a1]',
      ]);
      expect(
        db.matches.filter((m) => m.round !== 'GROUP').map((m) => m.id)
      ).toEqual(shellIds);
      // Response: the full elimination listing (getEliminationMatches).
      expect(summary(result as Array<Record<string, unknown>>)).toEqual([
        { no: 4, participants: 1, hasCourtKey: true },
        { no: 5, participants: 2, hasCourtKey: true },
        { no: 6, participants: 1, hasCourtKey: true },
      ]);
    });

    it('refuses while group matches are unfinished', async () => {
      const catId = seedRoundRobinCategory(
        db,
        { format: 'ROUND_ROBIN_TO_SE', hasGroupStage: true },
        [['a1', 'a2']]
      );
      db.addMatch({
        categoryId: catId,
        groupId: db.groups[0].id,
        round: 'GROUP',
        matchNumber: 9,
        status: 'IN_PROGRESS',
      });
      await expect(service.completeGroupStage(catId, 'host-1')).rejects.toThrow(
        new BadRequestException('1 group match(es) are not finished yet')
      );
    });

    it('refuses with fewer than two qualifiers', async () => {
      const catId = seedRoundRobinCategory(
        db,
        {
          format: 'ROUND_ROBIN_TO_SE',
          hasGroupStage: true,
          winnersPerGroup: 1,
        },
        [['a1']]
      );
      await expect(service.completeGroupStage(catId, 'host-1')).rejects.toThrow(
        new BadRequestException(
          'Not enough winners to generate elimination bracket'
        )
      );
      expect(bracketOf(db, catId)).toEqual([]);
    });
  });

  describe('completeGroupStage — direct elimination', () => {
    it('seeds every registration into a single-elimination bracket with BYEs', async () => {
      const cat = db.addCategory({
        format: 'SINGLE_ELIMINATION',
        matchFormat: 'BEST_OF_3',
        thirdPlaceMatch: false,
      });
      const catId = cat.id as string;
      ['r1', 'r2', 'r3', 'r4', 'r5'].forEach((id) =>
        db.addRegistration(catId, id)
      );
      const sibling = db.addCategory({});
      db.addMatch({ categoryId: sibling.id, round: 'F', matchNumber: 3 });
      db.addMatch({ categoryId: catId, round: 'SF', matchNumber: 9 });

      const result = await service.completeGroupStage(catId, 'host-1');

      expect(bracketOf(db, catId)).toEqual([
        '#4 QF FINISHED BEST_OF_3 score=BYE winner=r1 [1:r1]',
        '#5 QF SCHEDULED BEST_OF_3 [1:r4,2:r5]',
        '#6 QF FINISHED BEST_OF_3 score=BYE winner=r2 [1:r2]',
        '#7 QF FINISHED BEST_OF_3 score=BYE winner=r3 [1:r3]',
        '#8 SF SCHEDULED BEST_OF_3 [1:r1]',
        '#9 SF SCHEDULED BEST_OF_3 [1:r2,2:r3]',
        '#10 F SCHEDULED BEST_OF_3 []',
      ]);
      expect(
        (result as Array<Record<string, unknown>>).map((m) => m.matchNumber)
      ).toEqual([4, 5, 6, 7, 8, 9, 10]);
    });

    it('builds a linked double-elimination bracket with a reset grand final', async () => {
      const cat = db.addCategory({
        format: 'DOUBLE_ELIMINATION',
        matchFormat: 'BEST_OF_1',
        eliminationMatchFormat: 'BEST_OF_3',
        formatConfig: {
          doubleElimination: { isTrueDoubleElimination: true },
          roundFormats: { GF: 'BEST_OF_5' },
        },
      });
      const catId = cat.id as string;
      ['r1', 'r2', 'r3', 'r4'].forEach((id) => db.addRegistration(catId, id));

      const result = await service.completeGroupStage(catId, 'host-1');

      expect(bracketOf(db, catId)).toEqual([
        '#1 UB-SF SCHEDULED BEST_OF_3 UPPER [1:r1,2:r4] win=#3/1 lose=#4/1',
        '#2 UB-SF SCHEDULED BEST_OF_3 UPPER [1:r2,2:r3] win=#3/2 lose=#4/2',
        '#3 UB-F SCHEDULED BEST_OF_3 UPPER [] win=#6/1 lose=#5/2',
        '#4 LB-1 SCHEDULED BEST_OF_3 LOWER [] win=#5/1',
        '#5 LB-F SCHEDULED BEST_OF_3 LOWER [] win=#6/2',
        '#6 GF SCHEDULED BEST_OF_5 GF []',
        '#7 GF2 SCHEDULED BEST_OF_3 GF []',
      ]);
      expect(summary(result as Array<Record<string, unknown>>)).toHaveLength(7);
    });

    // KNOWN ISSUE (pinned as-is): first-round BYE matches are created already
    // FINISHED, and settleByes only resolves unfinished matches, so the BYE
    // winners (r1, r2) are never placed into UB-SF #5/#6. Fixing that is a
    // behaviour change and belongs in its own commit, which updates this spec.
    it('creates double-elimination BYEs without advancing their winners (current behaviour)', async () => {
      const cat = db.addCategory({
        format: 'DOUBLE_ELIMINATION',
        matchFormat: 'BEST_OF_1',
      });
      const catId = cat.id as string;
      ['r1', 'r2', 'r3', 'r4', 'r5', 'r6'].forEach((id) =>
        db.addRegistration(catId, id)
      );

      await service.completeGroupStage(catId, 'host-1');

      expect(bracketOf(db, catId)).toEqual([
        '#1 UB-QF FINISHED BEST_OF_1 UPPER score=BYE winner=r1 [1:r1] win=#5/1 lose=#8/1',
        '#2 UB-QF SCHEDULED BEST_OF_1 UPPER [1:r4,2:r5] win=#5/2 lose=#8/2',
        '#3 UB-QF FINISHED BEST_OF_1 UPPER score=BYE winner=r2 [1:r2] win=#6/1 lose=#9/1',
        '#4 UB-QF SCHEDULED BEST_OF_1 UPPER [1:r3,2:r6] win=#6/2 lose=#9/2',
        '#5 UB-SF SCHEDULED BEST_OF_1 UPPER [] win=#7/1 lose=#10/2',
        '#6 UB-SF SCHEDULED BEST_OF_1 UPPER [] win=#7/2 lose=#11/2',
        '#7 UB-F SCHEDULED BEST_OF_1 UPPER [] win=#14/1 lose=#13/2',
        '#8 LB-1 SCHEDULED BEST_OF_1 LOWER [] win=#10/1',
        '#9 LB-1 SCHEDULED BEST_OF_1 LOWER [] win=#11/1',
        '#10 LB-2 SCHEDULED BEST_OF_1 LOWER [] win=#12/1',
        '#11 LB-2 SCHEDULED BEST_OF_1 LOWER [] win=#12/2',
        '#12 LB-3 SCHEDULED BEST_OF_1 LOWER [] win=#13/1',
        '#13 LB-F SCHEDULED BEST_OF_1 LOWER [] win=#14/2',
        '#14 GF SCHEDULED BEST_OF_1 GF []',
      ]);
    });

    it('needs at least two registrations', async () => {
      const cat = db.addCategory({ format: 'SINGLE_ELIMINATION' });
      db.addRegistration(cat.id as string, 'r1');
      await expect(
        service.completeGroupStage(cat.id as string, 'host-1')
      ).rejects.toThrow(
        new BadRequestException('At least 2 registrations are needed')
      );
    });
  });

  describe('ensureEliminationShells', () => {
    it('pre-creates empty shells sized from the real groups, honouring round formats', async () => {
      const catId = seedRoundRobinCategory(
        db,
        {
          format: 'ROUND_ROBIN_TO_SE',
          hasGroupStage: true,
          groupCount: 1, // ignored: real groups win
          winnersPerGroup: null,
          thirdPlaceMatch: true,
          matchFormat: 'BEST_OF_1',
          eliminationMatchFormat: 'BEST_OF_3',
          formatConfig: { roundFormats: { QF: 'BEST_OF_5' } },
        },
        [
          ['a1', 'a2'],
          ['b1', 'b2'],
          ['c1', 'c2'],
        ]
      );

      await service.ensureEliminationShells(catId);
      await service.ensureEliminationShells(catId); // idempotent

      expect(bracketOf(db, catId)).toEqual([
        '#4 QF SCHEDULED BEST_OF_5 []',
        '#5 QF SCHEDULED BEST_OF_5 []',
        '#6 QF SCHEDULED BEST_OF_5 []',
        '#7 QF SCHEDULED BEST_OF_5 []',
        '#8 SF SCHEDULED BEST_OF_3 []',
        '#9 SF SCHEDULED BEST_OF_3 []',
        '#10 F SCHEDULED BEST_OF_3 []',
        '#11 3RD SCHEDULED BEST_OF_3 []',
      ]);
      expect(
        db.matches
          .filter((m) => m.round !== 'GROUP')
          .every((m) => m.groupId === null && m.categoryId === catId)
      ).toBe(true);
    });

    it('falls back to category.groupCount and skips 3RD for a final-only bracket', async () => {
      const cat = db.addCategory({
        format: 'ROUND_ROBIN_TO_SE',
        hasGroupStage: true,
        groupCount: 2,
        winnersPerGroup: 1,
        thirdPlaceMatch: true,
        matchFormat: 'BEST_OF_1',
      });
      await service.ensureEliminationShells(cat.id as string);
      expect(bracketOf(db, cat.id as string)).toEqual([
        '#1 F SCHEDULED BEST_OF_1 []',
      ]);
    });

    it('is a no-op for other formats and for fewer than two qualifiers', async () => {
      const rr = db.addCategory({
        format: 'ROUND_ROBIN',
        hasGroupStage: true,
        groupCount: 4,
      });
      const tiny = db.addCategory({
        format: 'ROUND_ROBIN_TO_SE',
        groupCount: 1,
        winnersPerGroup: 1,
      });
      await service.ensureEliminationShells(rr.id as string);
      await service.ensureEliminationShells(tiny.id as string);
      await service.ensureEliminationShells('missing');
      expect(db.matches).toHaveLength(0);
    });
  });

  describe('regenerateEliminationShells', () => {
    const seed = () =>
      seedRoundRobinCategory(
        db,
        {
          format: 'ROUND_ROBIN_TO_SE',
          hasGroupStage: true,
          winnersPerGroup: 1,
          matchFormat: 'BEST_OF_1',
        },
        [
          ['a1', 'a2'],
          ['b1', 'b2'],
        ]
      );

    it('rebuilds unscored shells against the current config', async () => {
      const catId = seed();
      db.addMatch({
        categoryId: catId,
        round: 'QF',
        matchNumber: 10,
        status: 'FINISHED',
        score: 'BYE',
      });
      db.addMatch({ categoryId: catId, round: 'SF', matchNumber: 11 });

      const result = await service.regenerateEliminationShells(catId, 'host-1');

      expect(bracketOf(db, catId)).toEqual(['#3 F SCHEDULED BEST_OF_1 []']);
      expect(summary(result as Array<Record<string, unknown>>)).toEqual([
        { no: 3, participants: 0, hasCourtKey: true },
      ]);
    });

    it.each([
      [{ status: 'IN_PROGRESS' }],
      [{ status: 'FINISHED', score: '21-15' }],
    ])('refuses once a playoff match is live or scored (%o)', async (data) => {
      const catId = seed();
      db.addMatch({ categoryId: catId, round: 'F', matchNumber: 3, ...data });
      await expect(
        service.regenerateEliminationShells(catId, 'host-1')
      ).rejects.toMatchObject({
        response: { code: 'HAS_SCORED_ELIMINATION' },
      });
      expect(bracketOf(db, catId)).toHaveLength(1);
    });

    it('rejects categories without a playoff stage', async () => {
      const cat = db.addCategory({ format: 'ROUND_ROBIN' });
      await expect(
        service.regenerateEliminationShells(cat.id as string, 'host-1')
      ).rejects.toThrow(BadRequestException);
    });
  });

  describe('ensurePlayoffMatches', () => {
    it('builds a direct knockout bracket once, then leaves it alone', async () => {
      const cat = db.addCategory({
        format: 'SINGLE_ELIMINATION',
        matchFormat: 'BEST_OF_1',
      });
      const catId = cat.id as string;
      ['r1', 'r2', 'r3'].forEach((id) => db.addRegistration(catId, id));

      await service.ensurePlayoffMatches(catId);
      const first = bracketOf(db, catId);
      await service.ensurePlayoffMatches(catId);

      expect(first).toEqual([
        '#1 SF FINISHED BEST_OF_1 score=BYE winner=r1 [1:r1]',
        '#2 SF SCHEDULED BEST_OF_1 [1:r2,2:r3]',
        '#3 F SCHEDULED BEST_OF_1 [1:r1]',
      ]);
      expect(bracketOf(db, catId)).toEqual(first);
    });

    it('creates shells for group-stage categories and skips pure round robin', async () => {
      const rrse = seedRoundRobinCategory(
        db,
        {
          format: 'ROUND_ROBIN_TO_SE',
          hasGroupStage: true,
          winnersPerGroup: 1,
        },
        [
          ['a1', 'a2'],
          ['b1', 'b2'],
        ]
      );
      const rr = db.addCategory({ format: 'ROUND_ROBIN' });
      db.addRegistration(rr.id as string, 'x1');
      db.addRegistration(rr.id as string, 'x2');

      await service.ensurePlayoffMatches(rrse);
      await service.ensurePlayoffMatches(rr.id as string);

      expect(bracketOf(db, rrse)).toEqual(['#3 F SCHEDULED BEST_OF_1 []']);
      expect(bracketOf(db, rr.id as string)).toEqual([]);
    });
  });
});
