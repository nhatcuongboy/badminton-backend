import { NotificationType, SessionStatus } from '@prisma/client';
import { SessionChangeNotifierService } from './session-change-notifier.service';

describe('SessionChangeNotifierService', () => {
  const findMany = jest.fn();
  const sessionFindMany = jest.fn();
  const createManyForUsers = jest.fn();
  const service = new SessionChangeNotifierService(
    {
      player: { findMany },
      session: { findMany: sessionFindMany },
    } as never,
    { createManyForUsers } as never
  );

  const schedule = {
    id: 's1',
    name: 'Kèo tối',
    status: SessionStatus.PREPARING as SessionStatus,
    startTime: new Date('2026-12-20T12:00:00Z'),
    endTime: new Date('2026-12-20T14:00:00Z'),
    venueId: 'v1',
    location: 'Sân A',
  };

  beforeEach(() => {
    jest.resetAllMocks();
    findMany.mockResolvedValue([
      { userId: 'host' },
      { userId: 'p1' },
      { userId: 'p2' },
    ]);
  });

  it('tells players when an upcoming session moves', async () => {
    await service.scheduleChanged(
      schedule,
      { ...schedule, startTime: new Date('2026-12-20T13:00:00Z') },
      'host'
    );

    expect(createManyForUsers).toHaveBeenCalledWith(
      ['p1', 'p2'],
      NotificationType.SESSION,
      'Kèo đã thay đổi',
      'Kèo "Kèo tối" vừa đổi thời gian hoặc địa điểm. Mở kèo để xem lại.',
      {
        action: 'session_schedule_changed',
        sessionId: 's1',
        sessionName: 'Kèo tối',
      }
    );
  });

  it('stays quiet for other edits and for sessions already running', async () => {
    await service.scheduleChanged(schedule, { ...schedule }, 'host');
    await service.scheduleChanged(
      { ...schedule, status: SessionStatus.IN_PROGRESS },
      { ...schedule, venueId: 'v2' },
      'host'
    );

    expect(createManyForUsers).not.toHaveBeenCalled();
  });

  it('tells players of a deleted session once it is gone', async () => {
    sessionFindMany.mockResolvedValue([{ id: 's1', name: 'Kèo tối' }]);

    const notify = await service.prepareDeletion(['s1'], 'host');
    expect(createManyForUsers).not.toHaveBeenCalled();
    await notify();

    expect(createManyForUsers).toHaveBeenCalledWith(
      ['p1', 'p2'],
      NotificationType.SESSION,
      'Kèo đã bị huỷ',
      'Kèo "Kèo tối" đã bị huỷ.',
      {
        action: 'session_cancelled',
        cancelledManually: 'true',
        sessionName: 'Kèo tối',
      }
    );
  });

  it('never throws when the notification fails', async () => {
    createManyForUsers.mockRejectedValue(new Error('push down'));

    await expect(
      service.scheduleChanged(schedule, { ...schedule, venueId: 'v2' }, 'host')
    ).resolves.toBeUndefined();
  });
});
