import { ClubOperationalStatus } from '@prisma/client';
import { ClubChangeNotifierService } from './club-change-notifier.service';

describe('ClubChangeNotifierService', () => {
  const findMembers = jest.fn();
  const createManyForUsers = jest.fn();
  const service = new ClubChangeNotifierService(
    { clubMember: { findMany: findMembers } } as never,
    { createManyForUsers } as never
  );
  const club = {
    id: 'c1',
    name: 'CLB Sao',
    hostId: 'host',
    operationalStatus: ClubOperationalStatus.ACTIVE,
  };
  const sent = () => createManyForUsers.mock.calls as unknown[][];

  beforeEach(() => {
    jest.resetAllMocks();
    findMembers.mockResolvedValue([{ userId: 'admin' }, { userId: 'm1' }]);
  });

  it('tells a member someone added, and a new leader', async () => {
    await service.memberAdded(club, 'm1', 'host');
    await service.leaderAssigned(club, 'm1', 'sysadmin');

    expect(sent().map((call) => [call[0], call[3], call[4]])).toEqual([
      [
        ['m1'],
        'Bạn đã là thành viên của CLB "CLB Sao".',
        { action: 'club_member_added', clubName: 'CLB Sao', clubId: 'c1' },
      ],
      [
        ['m1'],
        'Bạn được chuyển quyền trưởng nhóm của CLB "CLB Sao".',
        { action: 'club_leader_assigned', clubName: 'CLB Sao', clubId: 'c1' },
      ],
    ]);
  });

  it.each([
    [ClubOperationalStatus.INACTIVE, 'club_paused'],
    [ClubOperationalStatus.DISSOLVED, 'club_dissolved'],
  ])('tells the host and members when it turns %s', async (status, action) => {
    await service.statusChanged(club, status, 'admin');

    expect(sent()[0][0]).toEqual(['host', 'm1']);
    expect(sent()[0][4]).toMatchObject({ action });
  });

  it('stays quiet when it reopens or keeps its status', async () => {
    const paused = {
      ...club,
      operationalStatus: ClubOperationalStatus.INACTIVE,
    };
    await service.statusChanged(paused, ClubOperationalStatus.ACTIVE, 'admin');
    await service.statusChanged(
      paused,
      ClubOperationalStatus.INACTIVE,
      'admin'
    );

    expect(createManyForUsers).not.toHaveBeenCalled();
  });

  it('reads the members before a deletion, and tells them after', async () => {
    const notify = await service.prepareDeletion(club, 'host');
    expect(createManyForUsers).not.toHaveBeenCalled();
    findMembers.mockResolvedValue([]);
    await notify();

    expect(sent()[0][0]).toEqual(['admin', 'm1']);
    // No club id: there is nothing left to open.
    expect(sent()[0][4]).toEqual({
      action: 'club_deleted',
      clubName: 'CLB Sao',
    });
  });

  it('never fails the action behind it', async () => {
    findMembers.mockRejectedValue(new Error('db down'));
    const notify = await service.prepareDeletion(club, 'admin');
    await expect(notify()).resolves.toBeUndefined();
  });
});
