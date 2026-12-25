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

describe('PaymentsService proof notice', () => {
  const submit = async (recipients: string[], submitter: string) => {
    const createForUser = jest.fn().mockResolvedValue({});
    const recipientsOf = jest.fn().mockResolvedValue(recipients);
    const service = new PaymentsService(
      {
        paymentRecord: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'pay1',
            amount: 50000,
            status: PaymentStatus.PENDING,
            sessionId: 's1',
            hostId: 'host',
            player: { userId: submitter },
            registeredByUserId: null,
          }),
          update: jest.fn().mockResolvedValue({ id: 'pay1' }),
        },
        paymentReminderPayment: { findMany: jest.fn().mockResolvedValue([]) },
      } as never,
      { recipients: recipientsOf } as never,
      { createForUser } as never
    );
    await service.submit('pay1', {} as never, submitter);
    await new Promise(setImmediate);
    expect(recipientsOf).toHaveBeenCalledWith(
      { id: 's1', hostId: 'host' },
      'FINANCE'
    );
    return (createForUser.mock.calls as unknown[][]).map((call) => [
      call[0],
      (call[5] as { dedupeKey: string }).dedupeKey,
    ]);
  };

  it('tells the host and finance co-hosts, each on their own row', async () => {
    const key = 'session:s1:payment:pay1:proof-submitted';
    expect(await submit(['host', 'cohost'], 'p1')).toEqual([
      ['host', key],
      ['cohost', `${key}:user:cohost`],
    ]);
  });

  it('skips a co-host who submitted their own proof', async () => {
    const told = await submit(['host', 'cohost'], 'cohost');
    expect(told.map(([userId]) => userId)).toEqual(['host']);
  });
});
