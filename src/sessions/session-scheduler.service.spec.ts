import { SessionSchedulerService } from './session-scheduler.service';

describe('SessionSchedulerService notification claims', () => {
  const prisma = {
    session: {
      findMany: jest.fn(),
      updateMany: jest.fn(),
    },
  };
  const notifications = { createForUser: jest.fn() };
  const gateway = { notifyUser: jest.fn() };
  const sessionsService = {};
  const sessionAccess = { recipients: jest.fn().mockResolvedValue([]) };
  const changeNotifier = { startingSoon: jest.fn() };
  const service = new SessionSchedulerService(
    prisma as never,
    notifications as never,
    gateway as never,
    sessionsService as never,
    sessionAccess as never,
    changeNotifier as never
  );

  beforeEach(() => jest.clearAllMocks());

  it('reminds players of sessions about an hour away', async () => {
    const scheduledStartTime = new Date('2026-09-08T10:58:00.000Z');
    const session = { id: 's1', name: 'Kèo', hostId: 'h', scheduledStartTime };
    prisma.session.findMany.mockResolvedValue([session]);

    await service['sendPlayerStartReminders'](
      new Date('2026-09-08T10:00:00.000Z')
    );

    expect(prisma.session.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          status: 'PREPARING',
          isCrawled: false,
          scheduledStartTime: {
            gt: new Date('2026-09-08T10:55:00.000Z'),
            lte: new Date('2026-09-08T11:00:00.000Z'),
          },
        },
      })
    );
    expect(changeNotifier.startingSoon).toHaveBeenCalledWith(
      session,
      scheduledStartTime
    );
  });

  it('lets only one concurrent scheduler invocation claim a start reminder', async () => {
    const now = new Date('2026-09-08T10:00:00.000Z');
    const session = {
      id: 'session-1',
      name: 'Morning session',
      hostId: 'host-1',
    };
    prisma.session.findMany.mockResolvedValue([session]);
    prisma.session.updateMany
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 0 });
    notifications.createForUser.mockResolvedValue({ id: 'notification-1' });

    await Promise.all([
      service['sendStartReminders'](now),
      service['sendStartReminders'](now),
    ]);

    expect(prisma.session.updateMany).toHaveBeenCalledTimes(2);
    expect(notifications.createForUser).toHaveBeenCalledTimes(1);
    expect(notifications.createForUser).toHaveBeenCalledWith(
      'host-1',
      'SESSION',
      'Session starting in 15 minutes',
      expect.any(String),
      expect.objectContaining({
        sessionId: 'session-1',
        action: 'start_reminder',
      }),
      {
        dedupeKey: 'session:session-1:start-reminder',
        conflictMode: 'ONCE',
      }
    );
    expect(gateway.notifyUser).toHaveBeenCalledTimes(1);
  });
});
