import { MatchStatus } from '@prisma/client';
import { TournamentPeopleNotifierService } from './tournament-people-notifier.service';

describe('TournamentPeopleNotifierService', () => {
  const findTournament = jest.fn();
  const findLast = jest.fn();
  const createForUser = jest.fn();
  const umpires = [
    { id: 'u-an', userId: 'an' },
    { id: 'u-binh', userId: 'binh' },
    { id: 'u-guest', userId: null },
  ];
  const service = new TournamentPeopleNotifierService(
    {
      tournament: { findUnique: findTournament },
      tournamentUmpire: {
        findMany: jest.fn(({ where }: { where: { id: { in: string[] } } }) =>
          Promise.resolve(umpires.filter((u) => where.id.in.includes(u.id)))
        ),
      },
      notification: { findFirst: findLast },
    } as never,
    { createForUser } as never
  );
  const tournament = {
    id: 't1',
    name: 'Giải',
    status: 'PREPARING',
    isPublished: true,
  };
  const sent = () =>
    (createForUser.mock.calls as unknown[][]).map((call) => [
      call[0],
      (call[4] as { action: string }).action,
    ]);
  const refer = (
    from: string | null,
    to: string | null,
    status: MatchStatus = MatchStatus.SCHEDULED
  ) =>
    service.refereeChanged({ status, refereeId: from }, to, 't1', 'organizer');

  beforeEach(() => {
    createForUser.mockReset();
    findLast.mockReset().mockResolvedValue(null);
    findTournament.mockReset().mockResolvedValue(tournament);
  });

  it('tells a manager they were added or removed, on a draft too', async () => {
    findTournament.mockResolvedValue({ ...tournament, isPublished: false });
    await service.managerAdded('t1', 'm1', 'organizer');
    await service.managerRemoved('t1', 'm1', 'organizer');

    expect(sent()).toEqual([
      ['m1', 'tournament_manager_added'],
      ['m1', 'tournament_manager_removed'],
    ]);
  });

  it('tells a player the organizer added, unless it was themselves', async () => {
    await service.playerAdded('t1', 'p1', 'organizer');
    await service.playerAdded('t1', 'organizer', 'organizer');

    expect(sent()).toEqual([['p1', 'tournament_player_added']]);
  });

  it.each([
    ['a draft', { isPublished: false }],
    ['a cancelled tournament', { status: 'CANCELLED' }],
  ])('keeps players and referees out of %s', async (_, change) => {
    findTournament.mockResolvedValue({ ...tournament, ...change });
    await service.playerAdded('t1', 'p1', 'organizer');
    await refer(null, 'u-an');

    expect(sent()).toEqual([]);
  });

  it('tells both referees when a match changes hands', async () => {
    await refer('u-an', 'u-binh');

    expect(sent()).toEqual([
      ['an', 'tournament_referee_unassigned'],
      ['binh', 'tournament_referee_assigned'],
    ]);
  });

  it('tells a referee taken off a match', async () => {
    await refer('u-an', null);

    expect(sent()).toEqual([['an', 'tournament_referee_unassigned']]);
  });

  it.each([
    ['nothing changed', 'u-an', 'u-an', MatchStatus.SCHEDULED],
    ['the referee has no account', null, 'u-guest', MatchStatus.SCHEDULED],
    ['the match is over', null, 'u-an', MatchStatus.FINISHED],
  ])('stays quiet when %s', async (_, from, to, status) => {
    await refer(from, to, status);
    expect(sent()).toEqual([]);
  });

  it.each([
    ['unread and the same', 'tournament_referee_assigned', false, 0],
    ['already read', 'tournament_referee_assigned', true, 1],
    ['the opposite', 'tournament_referee_unassigned', false, 1],
  ])('with a last notice that is %s', async (_, action, isRead, count) => {
    findLast.mockResolvedValue({ isRead, data: { action } });
    await refer(null, 'u-an');

    expect(sent()).toHaveLength(count);
  });

  it('never fails the organizer action', async () => {
    findTournament.mockRejectedValue(new Error('db down'));
    await expect(refer(null, 'u-an')).resolves.toBeUndefined();
  });
});
