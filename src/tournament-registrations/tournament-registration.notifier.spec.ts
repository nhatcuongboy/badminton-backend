import { TournamentRegistrationNotifier } from './tournament-registration.notifier';

describe('TournamentRegistrationNotifier', () => {
  it.each([
    [true, 'tournament_registration_approved'],
    [false, 'tournament_registration_rejected'],
  ])('tells partners the outcome (approved: %s)', async (approved, action) => {
    const createForUser = jest.fn();
    const notifier = new TournamentRegistrationNotifier(
      {} as never,
      { createForUser } as never
    );

    await notifier.reviewed(
      {
        requestId: 'r1',
        tournamentId: 't1',
        tournamentName: 'Giải',
        categoryName: 'Đôi nam',
        requesterId: 'u1',
        requesterName: 'An',
        partnerUserIds: ['u2'],
      },
      approved
    );

    const calls = createForUser.mock.calls as unknown[][];
    expect(calls.map((call) => call[0])).toEqual(['u1', 'u2']);
    expect(calls[1][4]).toMatchObject({ action });
  });

  it('tells reviewers and partners when the requester withdraws', async () => {
    const createForUser = jest.fn();
    const findMany = jest
      .fn()
      .mockResolvedValue([{ userId: 'manager' }, { userId: 'u1' }]);
    const notifier = new TournamentRegistrationNotifier(
      { tournamentManager: { findMany } } as never,
      { createForUser } as never
    );

    await notifier.withdrawn(
      {
        requestId: 'r1',
        tournamentId: 't1',
        tournamentName: 'Giải',
        categoryName: 'Đôi nam',
        requesterId: 'u1',
        requesterName: 'An',
        partnerUserIds: ['u2', 'manager'],
      },
      'host'
    );

    const calls = createForUser.mock.calls as unknown[][];
    // Not the requester, and a partner who also manages hears it once.
    expect(calls.map((call) => call[0])).toEqual(['host', 'manager', 'u2']);
    expect(calls[0][3]).toBe('An đã huỷ đơn đăng ký Đôi nam ở giải "Giải".');
    expect(calls[0][4]).toMatchObject({
      action: 'tournament_registration_withdrawn',
      tournamentId: 't1',
    });
  });
});
