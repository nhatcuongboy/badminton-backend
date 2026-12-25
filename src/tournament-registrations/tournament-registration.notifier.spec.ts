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
});
