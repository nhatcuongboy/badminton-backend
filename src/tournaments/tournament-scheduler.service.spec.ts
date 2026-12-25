import { TournamentSchedulerService } from './tournament-scheduler.service';
import { TournamentEventType } from './realtime/tournaments.gateway';

describe('TournamentSchedulerService', () => {
  it('atomically cancels expired PREPARING tournaments and emits once', async () => {
    const prisma = {
      tournament: {
        findMany: jest.fn().mockResolvedValue([
          { id: 't1', name: 'A', status: 'PREPARING' },
          { id: 't2', name: 'B', status: 'PREPARING' },
        ]),
        updateMany: jest
          .fn()
          .mockResolvedValueOnce({ count: 1 })
          .mockResolvedValueOnce({ count: 0 }),
      },
    };
    const gateway = { notifyTournamentEvent: jest.fn() };
    const notify = jest.fn();
    const cancellationNotifier = {
      prepare: jest.fn().mockResolvedValue(notify),
    };
    const service = new TournamentSchedulerService(
      prisma as never,
      gateway as never,
      cancellationNotifier as never
    );

    await service.cancelExpiredPreparingTournaments(
      new Date('2026-09-07T17:00:00.000Z')
    );

    expect(prisma.tournament.findMany).toHaveBeenCalledWith({
      where: {
        status: 'PREPARING',
        endDate: { lt: new Date('2026-09-08T00:00:00.000Z') },
      },
      select: { id: true, name: true, status: true },
    });
    expect(gateway.notifyTournamentEvent).toHaveBeenCalledTimes(1);
    expect(gateway.notifyTournamentEvent).toHaveBeenCalledWith(
      't1',
      TournamentEventType.TOURNAMENT_ENDED,
      { status: 'CANCELLED', reason: 'expired_without_starting' }
    );
    // Only the tournament this run really cancelled.
    expect(cancellationNotifier.prepare).toHaveBeenCalledTimes(1);
    expect(cancellationNotifier.prepare).toHaveBeenCalledWith(
      { id: 't1', name: 'A', status: 'PREPARING' },
      null
    );
    expect(notify).toHaveBeenCalledTimes(1);
  });
});
