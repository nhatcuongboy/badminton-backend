import { ScheduleService } from './schedule.service';

describe('ScheduleService court call', () => {
  it('saves the call for every player and refreshes it on a new court', async () => {
    const createForUser = jest.fn().mockResolvedValue({});
    const member = (userId: string | null) => ({ player: { userId } });
    const service = new ScheduleService(
      {
        categoryRegistration: {
          findMany: jest.fn().mockResolvedValue([
            { player: { userId: 'p1' }, pair: null },
            { player: null, pair: { members: [member('p2'), member(null)] } },
          ]),
        },
      } as never,
      {} as never,
      { createForUser } as never
    );

    await service['notifyMatchParticipants'](
      't1',
      { id: 'm1', participants: [{ categoryRegistrationId: 'r1' }] },
      { courtName: null, courtNumber: 3 }
    );

    const calls = createForUser.mock.calls as unknown[][];
    expect(calls.map((call) => call[0])).toEqual(['p1', 'p2']);
    expect(calls[0][3]).toBe(
      'Trận đấu của bạn đã được xếp vào Sân 3. Vui lòng chuẩn bị ra sân!'
    );
    expect(calls[0][4]).toEqual({
      action: 'tournament_match_calling',
      tournamentId: 't1',
      matchId: 'm1',
      courtName: 'Sân 3',
    });
    expect(calls[0][5]).toEqual({
      dedupeKey: 'tournament-match:m1:call:user:p1',
      conflictMode: 'COALESCE',
    });
  });
});
