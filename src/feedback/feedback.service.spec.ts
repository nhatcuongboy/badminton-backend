import { FeedbackStatus, FeedbackType, NotificationType } from '@prisma/client';
import { FeedbackService } from './feedback.service';

describe('FeedbackService.updateStatus', () => {
  const existing = {
    id: 'fb-1',
    type: FeedbackType.BUG_REPORT as FeedbackType,
    userId: 'reporter',
    title: 'Không mở được lịch',
    status: FeedbackStatus.PENDING as FeedbackStatus,
    adminNote: null as string | null,
  };
  const findUnique = jest.fn();
  const update = jest.fn();
  const createManyForUsers = jest.fn();
  const service = new FeedbackService(
    { feedback: { findUnique, update } } as never,
    {} as never,
    { createManyForUsers } as never
  );

  const run = async (
    status: FeedbackStatus,
    overrides: Partial<typeof existing> = {},
    adminNote?: string,
    adminId = 'admin'
  ) => {
    const before = { ...existing, ...overrides };
    findUnique.mockResolvedValue(before);
    update.mockResolvedValue({
      ...before,
      status,
      adminNote: adminNote ?? before.adminNote,
    });
    return service.updateStatus('fb-1', { status, adminNote }, adminId);
  };

  beforeEach(() => {
    jest.resetAllMocks();
    createManyForUsers.mockResolvedValue([]);
  });

  it('notifies the reporter when a bug report is resolved', async () => {
    await run(FeedbackStatus.RESOLVED, {}, '  Đã sửa ở bản mới  ');

    expect(createManyForUsers).toHaveBeenCalledWith(
      ['reporter'],
      NotificationType.SYSTEM,
      'Lỗi bạn báo đã được xử lý',
      'Báo lỗi "Không mở được lịch" của bạn đã được xử lý. Phản hồi: Đã sửa ở bản mới',
      {
        action: 'bug_report_resolved',
        feedbackId: 'fb-1',
        feedbackTitle: 'Không mở được lịch',
        feedbackStatus: FeedbackStatus.RESOLVED,
        adminNote: 'Đã sửa ở bản mới',
        url: '/feedback',
        route: '/feedback',
      }
    );
  });

  it.each([
    [FeedbackStatus.IN_PROGRESS, 'bug_report_in_progress'],
    [FeedbackStatus.CLOSED, 'bug_report_closed'],
  ])('uses the %s action', async (status, action) => {
    await run(status);

    const [, , title, message, data] = createManyForUsers.mock
      .calls[0] as unknown[];
    expect(title).not.toBe('');
    expect(message).not.toContain('Phản hồi');
    expect(data).toMatchObject({ action });
    expect(data).not.toHaveProperty('adminNote');
  });

  it('shortens a long admin note so the push payload stays small', async () => {
    await run(FeedbackStatus.RESOLVED, {}, 'a'.repeat(2000));

    const data = (createManyForUsers.mock.calls[0] as unknown[])[4];
    expect(data).toMatchObject({ adminNote: `${'a'.repeat(200)}…` });
  });

  it.each([
    [FeedbackStatus.RESOLVED, FeedbackStatus.RESOLVED],
    [FeedbackStatus.IN_PROGRESS, FeedbackStatus.PENDING],
  ])('stays quiet going from %s to %s', async (from, to) => {
    await run(to, { status: from });

    expect(createManyForUsers).not.toHaveBeenCalled();
  });

  it('stays quiet for contact messages', async () => {
    await run(FeedbackStatus.RESOLVED, { type: FeedbackType.CONTACT });

    expect(createManyForUsers).not.toHaveBeenCalled();
  });

  it('stays quiet when admins resolve their own report', async () => {
    await run(FeedbackStatus.RESOLVED, {}, undefined, 'reporter');

    expect(createManyForUsers).not.toHaveBeenCalled();
  });

  it('still saves the status when the notification fails', async () => {
    createManyForUsers.mockRejectedValue(new Error('push down'));

    await expect(run(FeedbackStatus.RESOLVED)).resolves.toMatchObject({
      status: FeedbackStatus.RESOLVED,
    });
  });
});
