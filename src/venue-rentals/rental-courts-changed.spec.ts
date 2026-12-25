import { localizePush } from '../notifications/push-localization';
import { buildVenueRentalsService } from './testing/build-venue-rentals-service';

describe('VenueRentalsService reallocateCourts notice', () => {
  const setup = (nextCourts: string[]) => {
    const rental = (courts: string[]) => ({
      id: 'r1',
      venueId: 'v1',
      requesterId: 'renter',
      status: 'CONFIRMED',
      confirmedStartTime: new Date('2026-12-26T12:00:00Z'),
      confirmedEndTime: new Date('2026-12-26T14:00:00Z'),
      confirmedNumberOfCourts: courts.length,
      confirmedSegments: null,
      venue: {
        name: 'Sân Hoa Mai',
        timezone: 'Asia/Ho_Chi_Minh',
        courtSelectionEnabled: true,
      },
      courtAllocations: courts.map((id) => ({
        courtId: id,
        court: { id, name: `Sân ${id}` },
      })),
    });
    const prisma = {
      venueRentalRequest: {
        findUnique: jest
          .fn()
          .mockResolvedValueOnce(rental(['1', '2']))
          .mockResolvedValueOnce(rental(nextCourts)),
        update: jest.fn(),
      },
      venueRentalEvent: { create: jest.fn() },
      $transaction: (work: (tx: unknown) => unknown) => work(prisma),
    };
    const createForUser = jest.fn();
    const { service } = buildVenueRentalsService(
      prisma as never,
      {} as never,
      { assertManager: jest.fn() } as never,
      { createForUser } as never,
      {
        lockVenueDay: jest.fn(),
        releaseRequestAllocations: jest.fn(),
        allocateRequest: jest.fn().mockResolvedValue(nextCourts),
      } as never,
      {} as never
    );
    return { service, createForUser };
  };
  const move = (service: ReturnType<typeof setup>['service'], to: string[]) =>
    service.reallocateCourts('r1', { courtIds: to }, 'manager', 'HOST');

  it('tells the renter the venue, local time and new courts', async () => {
    const { service, createForUser } = setup(['3', '4']);
    await move(service, ['3', '4']);

    const [userId, type, title, message, data] = createForUser.mock
      .calls[0] as [string, string, string, string, Record<string, string>];
    expect([userId, type, title]).toEqual([
      'renter',
      'VENUE_RENTAL',
      'Sân của bạn đã được đổi',
    ]);
    expect(message).toBe(
      'Lịch thuê tại "Sân Hoa Mai" lúc 26/12, 19:00 chuyển sang Sân 3, Sân 4.'
    );
    expect(data).toMatchObject({
      action: 'rental_courts_changed',
      rentalRequestId: 'r1',
    });
    // The push is filled again from `data`, per device locale.
    expect(localizePush({ title, message, data }, 'en').message).toBe(
      'Your booking at "Sân Hoa Mai" at 26/12, 19:00 moved to Sân 3, Sân 4.'
    );
  });

  it('stays quiet when the courts are the same in another order', async () => {
    const { service, createForUser } = setup(['2', '1']);
    await move(service, ['2', '1']);

    expect(createForUser).not.toHaveBeenCalled();
  });
});
