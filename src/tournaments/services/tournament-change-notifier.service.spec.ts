import { NotificationType } from '@prisma/client';
import { TournamentChangeNotifierService } from './tournament-change-notifier.service';

describe('TournamentChangeNotifierService', () => {
  const findTournament = jest.fn();
  const findMatches = jest.fn();
  const findPlayers = jest.fn();
  const findRequests = jest.fn();
  const findNotifications = jest.fn();
  const createManyForUsers = jest.fn();
  const service = new TournamentChangeNotifierService(
    {
      tournament: { findUnique: findTournament },
      categoryMatch: { findMany: findMatches },
      tournamentPlayer: { findMany: findPlayers },
      tournamentRegistrationRequest: { findMany: findRequests },
      notification: { findMany: findNotifications },
    } as never,
    { createManyForUsers } as never
  );

  const details = {
    id: 't1',
    name: 'Giải mùa đông',
    status: 'PREPARING',
    isPublished: true,
    startDate: new Date('2027-01-10'),
    endDate: new Date('2027-01-11'),
    tournamentVenues: [{ id: 'tv1' }],
  };
  const single = (userId: string | null) => ({
    categoryRegistration: { player: { userId }, pair: null },
  });
  const pair = (...userIds: string[]) => ({
    categoryRegistration: {
      player: null,
      pair: { members: userIds.map((userId) => ({ player: { userId } })) },
    },
  });
  const match = (overrides: Record<string, unknown> = {}) => ({
    id: 'm1',
    status: 'SCHEDULED',
    startTime: null,
    courtId: null,
    category: { tournament: details },
    participants: [single('p1'), pair('p2', 'p3')],
    ...overrides,
  });
  const at = (hour: number) => new Date(Date.UTC(2027, 0, 10, hour));

  beforeEach(() => {
    jest.resetAllMocks();
    findPlayers.mockResolvedValue([{ userId: 'p1' }, { userId: 'host' }]);
    findRequests.mockResolvedValue([{ userId: 'applicant' }]);
    findNotifications.mockResolvedValue([]);
  });

  const editDetails = async (before: unknown, after: unknown) => {
    findTournament.mockResolvedValueOnce(before).mockResolvedValueOnce(after);
    const notify = await service.prepareDetails('t1', 'host');
    expect(createManyForUsers).not.toHaveBeenCalled();
    await notify();
  };
  const editMatch = async (before: unknown, after: unknown) => {
    findMatches.mockResolvedValueOnce([before]).mockResolvedValueOnce([after]);
    await (
      await service.prepareMatches(['m1'], 'host')
    )();
  };

  it.each([
    ['dates', { startDate: new Date('2027-01-09') }],
    ['main venue', { tournamentVenues: [{ id: 'tv2' }] }],
  ])('tells players and applicants when the %s change', async (_, change) => {
    await editDetails(details, { ...details, ...change });

    expect(createManyForUsers).toHaveBeenCalledWith(
      ['p1', 'applicant'],
      NotificationType.TOURNAMENT,
      'Giải đấu đã thay đổi',
      'Giải "Giải mùa đông" vừa đổi ngày hoặc địa điểm. Mở giải để xem lại.',
      {
        action: 'tournament_details_changed',
        tournamentId: 't1',
        tournamentName: 'Giải mùa đông',
      }
    );
  });

  it.each([
    ['nothing relevant changed', details, details],
    ['the first venue is set', { ...details, tournamentVenues: [] }, details],
    [
      'it is still a draft',
      { ...details, isPublished: false },
      { ...details, isPublished: false, endDate: new Date('2027-01-12') },
    ],
    [
      'it was cancelled in the same edit',
      details,
      { ...details, status: 'CANCELLED', endDate: new Date('2027-01-12') },
    ],
  ])('stays quiet when %s', async (_, before, after) => {
    await editDetails(before, after);
    expect(createManyForUsers).not.toHaveBeenCalled();
  });

  it.each([
    ['a first time', match(), match({ startTime: at(8), courtId: 'c1' })],
    ['a new time', match({ startTime: at(8) }), match({ startTime: at(9) })],
    [
      'a new court',
      match({ startTime: at(8), courtId: 'c1' }),
      match({ startTime: at(8), courtId: 'c2' }),
    ],
  ])('tells a match its players, singles and pairs, of %s', async (_, a, b) => {
    await editMatch(a, b);

    const call = createManyForUsers.mock.calls[0] as unknown[];
    expect(call[0]).toEqual(['p1', 'p2', 'p3']);
    expect(call[4]).toEqual({
      action: 'tournament_schedule_changed',
      tournamentId: 't1',
      tournamentName: 'Giải mùa đông',
    });
  });

  it.each([
    [
      'saved without a change',
      match({ startTime: at(8) }),
      match({ startTime: at(8) }),
    ],
    ['cleared', match({ startTime: at(8) }), match()],
    [
      'already over',
      match({ startTime: at(8) }),
      match({ startTime: at(9), status: 'FINISHED' }),
    ],
  ])('stays quiet for a match that is %s', async (_, before, after) => {
    await editMatch(before, after);
    expect(createManyForUsers).not.toHaveBeenCalled();
  });

  it('skips players who still have a recent unread notice', async () => {
    findNotifications.mockResolvedValue([{ userId: 'p2' }]);
    await editMatch(match(), match({ startTime: at(8) }));

    expect((createManyForUsers.mock.calls[0] as unknown[])[0]).toEqual([
      'p1',
      'p3',
    ]);
  });

  it('never fails the edit when a lookup or the notification fails', async () => {
    findTournament.mockRejectedValue(new Error('db down'));
    const notify = await service.prepareDetails('t1', 'host');
    await expect(notify()).resolves.toBeUndefined();

    createManyForUsers.mockRejectedValue(new Error('push down'));
    await expect(
      editMatch(match(), match({ startTime: at(8) }))
    ).resolves.toBeUndefined();
  });
});
