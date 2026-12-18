import { NotificationType, TournamentStatus } from '@prisma/client';
import { TournamentCancellationNotifierService } from './tournament-cancellation-notifier.service';

describe('TournamentCancellationNotifierService', () => {
  const players = jest.fn();
  const requests = jest.fn();
  const createManyForUsers = jest.fn();
  const service = new TournamentCancellationNotifierService(
    {
      tournamentPlayer: { findMany: players },
      tournamentRegistrationRequest: { findMany: requests },
    } as never,
    { createManyForUsers } as never
  );
  const tournament = {
    id: 't1',
    name: 'Giải mùa đông',
    status: TournamentStatus.PREPARING as TournamentStatus,
  };

  beforeEach(() => {
    jest.resetAllMocks();
    players.mockResolvedValue([{ userId: 'p1' }, { userId: 'host' }]);
    requests.mockResolvedValue([{ userId: 'p1' }, { userId: 'applicant' }]);
  });

  it('tells players and applicants, once each, without a link after deletion', async () => {
    const notify = await service.prepare(tournament, 'host', {
      deleted: true,
    });
    await notify();

    expect(createManyForUsers).toHaveBeenCalledWith(
      expect.arrayContaining(['p1', 'applicant']),
      NotificationType.TOURNAMENT,
      'Giải đấu đã bị huỷ',
      'Giải "Giải mùa đông" đã bị huỷ.',
      { action: 'tournament_cancelled', tournamentName: 'Giải mùa đông' }
    );
    const recipients = (
      createManyForUsers.mock.calls[0] as unknown[]
    )[0] as string[];
    expect(recipients).not.toContain('host');
  });

  it('links to a cancelled tournament that still exists', async () => {
    await (
      await service.prepare(tournament, 'host')
    )();

    expect((createManyForUsers.mock.calls[0] as unknown[])[4]).toMatchObject({
      tournamentId: 't1',
    });
  });

  it('stays quiet for a tournament that already ended', async () => {
    await (
      await service.prepare(
        { ...tournament, status: TournamentStatus.FINISHED },
        'host'
      )
    )();

    expect(createManyForUsers).not.toHaveBeenCalled();
  });
});
