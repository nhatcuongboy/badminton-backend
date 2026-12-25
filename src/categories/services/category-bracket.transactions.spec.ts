import { Test } from '@nestjs/testing';
import { CategoriesService } from '../categories.service';
import { CATEGORY_SERVICE_PROVIDERS } from '../categories.providers';
import { PrismaService } from '../../prisma/prisma.service';
import { TournamentsGateway } from '../../tournaments/realtime/tournaments.gateway';
import { TournamentAccessService } from '../../common/tournament-access/tournament-access.service';
import { ScheduleService } from '../../tournaments/services/schedule.service';
import { TournamentChangeNotifierService } from '../../tournaments/services/tournament-change-notifier.service';
import { TournamentPeopleNotifierService } from '../../tournaments/services/tournament-people-notifier.service';
import { PointsService } from '../../points/points.service';
import { FakeCategoryDb } from '../testing/fake-category-db';

/**
 * Bracket writes are atomic: when a write fails part-way, the bracket that was
 * there before is left exactly as it was (no half-deleted, half-built rows).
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

/** Elimination rows and their participants, by id. */
function eliminationState(db: FakeCategoryDb, categoryId: string) {
  const matches = db.matches.filter(
    (m) => m.categoryId === categoryId && m.round !== 'GROUP'
  );
  const ids = new Set(matches.map((m) => m.id));
  return {
    matches: matches.map((m) => ({ ...m })),
    participants: db.participants
      .filter((p) => ids.has(p.matchId))
      .map((p) => ({ ...p })),
  };
}

describe('Bracket writes are transactional', () => {
  let db: FakeCategoryDb;
  let service: CategoriesService;

  beforeEach(async () => {
    db = new FakeCategoryDb();
    service = await buildService(db);
  });

  const addRegistrations = (categoryId: string, count: number) => {
    for (let i = 1; i <= count; i++) db.addRegistration(categoryId, `r${i}`);
  };

  it('keeps the previous single-elimination bracket when regeneration fails part-way', async () => {
    const cat = db.addCategory({
      format: 'SINGLE_ELIMINATION',
      thirdPlaceMatch: true,
    });
    const catId = cat.id as string;
    addRegistrations(catId, 7);
    await service.completeGroupStage(catId, 'host-1');
    const before = eliminationState(db, catId);
    expect(before.matches).toHaveLength(8); // 4 QF + 2 SF + F + 3RD

    db.failAfterWrites = 3;
    await expect(service.completeGroupStage(catId, 'host-1')).rejects.toThrow(
      'Simulated DB failure'
    );

    expect(eliminationState(db, catId)).toEqual(before);
  });

  it('keeps the previous double-elimination bracket when regeneration fails part-way', async () => {
    const cat = db.addCategory({ format: 'DOUBLE_ELIMINATION' });
    const catId = cat.id as string;
    addRegistrations(catId, 4);
    await service.completeGroupStage(catId, 'host-1');
    const before = eliminationState(db, catId);
    expect(before.matches).toHaveLength(6);

    // 6 matches + 4 participants are written, then routing links: fail on
    // the third link, after every match was already created.
    db.failAfterWrites = 12;
    await expect(service.completeGroupStage(catId, 'host-1')).rejects.toThrow(
      'Simulated DB failure'
    );

    expect(eliminationState(db, catId)).toEqual(before);
  });

  it('keeps the previous shells when regenerating them fails part-way', async () => {
    const cat = db.addCategory({
      format: 'ROUND_ROBIN_TO_SE',
      hasGroupStage: true,
      groupCount: 4,
      winnersPerGroup: 2,
    });
    const catId = cat.id as string;
    await service.ensureEliminationShells(catId);
    const before = eliminationState(db, catId);
    expect(before.matches).toHaveLength(7);

    db.failAfterWrites = 2;
    await expect(
      service.regenerateEliminationShells(catId, 'host-1')
    ).rejects.toThrow('Simulated DB failure');

    expect(eliminationState(db, catId)).toEqual(before);
  });

  it('leaves shells unfilled when filling them fails part-way', async () => {
    const cat = db.addCategory({
      format: 'ROUND_ROBIN_TO_SE',
      hasGroupStage: true,
      winnersPerGroup: 2,
    });
    const catId = cat.id as string;
    let matchNumber = 1;
    const groups: Array<[number, [string, string]]> = [
      [1, ['a1', 'a2']],
      [2, ['b1', 'b2']],
    ];
    for (const [groupNumber, regs] of groups) {
      regs.forEach((id) => db.addRegistration(catId, id));
      const group = db.addGroup(catId, groupNumber, [...regs]);
      db.addGroupResult(
        catId,
        group.id as string,
        matchNumber++,
        regs[0],
        regs[1]
      );
    }
    await service.ensureEliminationShells(catId);
    const before = eliminationState(db, catId);

    db.failAfterWrites = 2; // the first SF pair lands, the second does not
    await expect(service.completeGroupStage(catId, 'host-1')).rejects.toThrow(
      'Simulated DB failure'
    );

    expect(eliminationState(db, catId)).toEqual(before);
    expect(before.participants).toHaveLength(0);
  });
});
