import { NotificationType, SessionStatus } from '@prisma/client';
import { SessionChangeNotifierService } from './session-change-notifier.service';

describe('SessionChangeNotifierService', () => {
  const findMany = jest.fn();
  const sessionFindMany = jest.fn();
  const managerFindMany = jest.fn();
  const createManyForUsers = jest.fn();
  const service = new SessionChangeNotifierService(
    {
      player: { findMany },
      session: { findMany: sessionFindMany },
      sessionManager: { findMany: managerFindMany },
    } as never,
    { createManyForUsers } as never
  );

  const schedule = {
    id: 's1',
    name: 'Kèo tối',
    hostId: 'host',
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
    managerFindMany.mockResolvedValue([{ userId: 'cohost' }]);
  });

  it('tells players and co-hosts when an upcoming session moves', async () => {
    await service.scheduleChanged(
      schedule,
      { ...schedule, startTime: new Date('2026-12-20T13:00:00Z') },
      'host'
    );

    expect(createManyForUsers).toHaveBeenCalledWith(
      ['cohost', 'p1', 'p2'],
      NotificationType.SESSION,
      'Kèo đã thay đổi',
      'Kèo "Kèo tối" vừa đổi thời gian hoặc địa điểm. Mở kèo để xem lại.',
      {
        action: 'session_schedule_changed',
        sessionId: 's1',
        sessionName: 'Kèo tối',
      },
      undefined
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
    sessionFindMany.mockResolvedValue([
      { id: 's1', name: 'Kèo tối', hostId: 'host' },
    ]);

    const notify = await service.prepareDeletion(['s1'], 'host');
    expect(createManyForUsers).not.toHaveBeenCalled();
    await notify();

    expect(createManyForUsers).toHaveBeenCalledWith(
      ['cohost', 'p1', 'p2'],
      NotificationType.SESSION,
      'Kèo đã bị huỷ',
      'Kèo "Kèo tối" đã bị huỷ.',
      {
        action: 'session_cancelled',
        cancelledManually: 'true',
        sessionName: 'Kèo tối',
      },
      undefined
    );
  });

  const sent = () => createManyForUsers.mock.calls as unknown[][];
  const keyFor = (call: unknown[], userId: string) =>
    (call[5] as { dedupeKey: (id: string) => string }).dedupeKey(userId);

  it('tells pending applicants and co-hosts of a cancellation', async () => {
    await service.cancelled(schedule, 'host');

    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          registrationStatus: { in: ['APPROVED', 'PENDING'] },
        }) as unknown,
      })
    );
    expect(sent()[0][0]).toEqual(['cohost', 'p1', 'p2']);
    expect(sent()[0][3]).toBe('Kèo "Kèo tối" đã bị huỷ.');
  });

  it('tells the host when an admin cancels', async () => {
    await service.cancelled(schedule, 'admin');

    expect(sent()[0][0]).toEqual(['host', 'cohost', 'p1', 'p2']);
  });

  it('says the system cancelled it when the scheduler did', async () => {
    await service.cancelledAutomatically(schedule);

    expect(sent()[0][0]).toEqual(['cohost', 'p1', 'p2']);
    expect(sent()[0][4]).not.toHaveProperty('cancelledManually');
  });

  it('tells approved players of a manual start, under the scheduler key', async () => {
    await service.started(schedule, 'cohost');

    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          registrationStatus: { in: ['APPROVED'] },
        }) as unknown,
      })
    );
    expect(sent()[0][0]).toEqual(['p1', 'p2']);
    expect(sent()[0][4]).toMatchObject({ action: 'session_auto_started' });
    expect(keyFor(sent()[0], 'p1')).toBe('session:s1:auto-started:user:p1');
  });

  it('reminds again only when the start time moved', async () => {
    const seven = new Date('2026-12-20T12:00:00Z');
    await service.startingSoon(schedule, seven);
    await service.startingSoon(schedule, seven);
    await service.startingSoon(schedule, new Date('2026-12-20T13:00:00Z'));

    expect(sent()[0][0]).toEqual(['p1', 'p2']);
    expect(sent()[0][4]).toMatchObject({ action: 'player_start_reminder' });
    const [first, repeat, moved] = sent().map((call) => keyFor(call, 'p1'));
    expect(repeat).toBe(first);
    expect(moved).not.toBe(first);
  });

  it('follows a direct status change only out of PREPARING', async () => {
    await service.statusChanged(schedule, SessionStatus.IN_PROGRESS, 'host');
    await service.statusChanged(schedule, SessionStatus.CANCELLED, 'host');
    await service.statusChanged(schedule, SessionStatus.FINISHED, 'host');
    await service.statusChanged(
      { ...schedule, status: SessionStatus.FINISHED },
      SessionStatus.IN_PROGRESS,
      'host'
    );

    expect(sent().map((call) => call[4])).toEqual([
      expect.objectContaining({ action: 'session_auto_started' }),
      expect.objectContaining({ action: 'session_cancelled' }),
    ]);
  });

  it('never throws when the notification fails', async () => {
    createManyForUsers.mockRejectedValue(new Error('push down'));

    await expect(
      service.scheduleChanged(schedule, { ...schedule, venueId: 'v2' }, 'host')
    ).resolves.toBeUndefined();
  });
});
