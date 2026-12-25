import { PaymentStatus } from '@prisma/client';
import { PaymentsService } from './payments.service';

describe('PaymentsService decision notices', () => {
  const findUnique = jest.fn();
  const createForUser = jest.fn();
  const service = new PaymentsService(
    {
      paymentRecord: {
        findUnique,
        update: jest.fn().mockResolvedValue({ id: 'pay1', amount: 50000 }),
      },
      paymentReminderPayment: { findMany: jest.fn().mockResolvedValue([]) },
    } as never,
    { assertAccess: jest.fn(), assertNotOwnRecord: jest.fn() } as never,
    { createForUser } as never
  );
  const payment = (status: PaymentStatus) => ({
    id: 'pay1',
    amount: 50000,
    status,
    session: { id: 's1', hostId: 'host', name: 'Kèo tối' },
    player: { userId: 'p1' },
    registeredByUserId: null,
  });

  beforeEach(() => {
    createForUser.mockReset().mockResolvedValue({});
  });

  it.each(['approve', 'reject'] as const)(
    '%s notifies on every round, refreshing the same row',
    async (decide) => {
      findUnique.mockResolvedValue(payment(PaymentStatus.SUBMITTED));
      await service[decide]('pay1', {}, 'host');
      await service[decide]('pay1', {}, 'host');

      expect(createForUser).toHaveBeenCalledTimes(2);
      expect((createForUser.mock.calls[1] as unknown[])[5]).toMatchObject({
        conflictMode: 'COALESCE',
      });
    }
  );

  it.each([
    ['approve', PaymentStatus.APPROVED],
    ['reject', PaymentStatus.REJECTED],
  ] as const)('%s stays quiet when it changes nothing', async (decide, was) => {
    findUnique.mockResolvedValue(payment(was));
    await service[decide]('pay1', {}, 'host');

    expect(createForUser).not.toHaveBeenCalled();
  });
});
