import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  BadRequestException,
  Logger,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import { storedPushText } from '../notifications/push-localization';
import {
  SubmitPaymentDto,
  ApprovePaymentDto,
  RejectPaymentDto,
  BulkApproveDto,
} from './dto';
import {
  PaymentStatus,
  FeeType,
  RegistrationStatus,
  SessionStatus,
  PaymentReminderStatus,
} from '@prisma/client';
import { SessionAccessService } from '../common/session-access/session-access.service';

@Injectable()
export class PaymentsService {
  private readonly logger = new Logger(PaymentsService.name);

  private readonly paymentSelect = {
    id: true,
    sessionId: true,
    playerId: true,
    registeredByUserId: true,
    hostId: true,
    amount: true,
    paymentMethod: true,
    status: true,
    proofImageUrl: true,
    proofNotes: true,
    hostNotes: true,
    submittedAt: true,
    approvedAt: true,
    rejectedAt: true,
    createdAt: true,
    updatedAt: true,
  };

  private readonly paymentWithPlayerSelect = {
    ...this.paymentSelect,
    player: {
      select: {
        id: true,
        playerNumber: true,
        name: true,
        gender: true,
        isClubMember: true,
        clubId: true,
        clubFeeApplied: true,
        club: {
          select: {
            id: true,
            name: true,
            color: true,
          },
        },
        user: {
          select: {
            id: true,
            name: true,
            image: true,
          },
        },
      },
    },
  };

  constructor(
    private prisma: PrismaService,
    private access: SessionAccessService,
    private notifications: NotificationsService
  ) {}

  // Get all payments for a session (host view)
  async findBySession(
    sessionId: string,
    userId: string,
    status?: PaymentStatus,
    role?: string
  ) {
    // Verify user is the host
    const session = await this.prisma.session.findUnique({
      where: { id: sessionId },
      select: { id: true, hostId: true, status: true },
    });

    if (!session) {
      throw new NotFoundException('Session not found');
    }

    await this.access.assertAccess(session, userId, role, 'FINANCE');

    const payments = await this.prisma.paymentRecord.findMany({
      where: {
        sessionId,
        ...(status ? { status } : {}),
        // Only bill slots the host has approved: pending join requests and
        // rejected players must not show up as income (records may already
        // exist for them from before approval / before being rejected).
        player: { registrationStatus: RegistrationStatus.APPROVED },
      },
      select: this.paymentWithPlayerSelect,
      orderBy: { createdAt: 'asc' },
    });

    // Calculate stats
    const stats = {
      total: payments.length,
      pending: payments.filter((p) => p.status === PaymentStatus.PENDING)
        .length,
      submitted: payments.filter((p) => p.status === PaymentStatus.SUBMITTED)
        .length,
      approved: payments.filter((p) => p.status === PaymentStatus.APPROVED)
        .length,
      rejected: payments.filter((p) => p.status === PaymentStatus.REJECTED)
        .length,
      totalAmount: payments.reduce((sum, p) => sum + p.amount, 0),
      paidAmount: payments
        .filter((p) => p.status === PaymentStatus.APPROVED)
        .reduce((sum, p) => sum + p.amount, 0),
    };

    return { payments, stats };
  }

  // Get player's payments for a session
  async findMyPayments(sessionId: string, userId: string) {
    const payments = await this.prisma.paymentRecord.findMany({
      where: {
        sessionId,
        OR: [{ player: { userId } }, { registeredByUserId: userId }],
      },
      select: this.paymentWithPlayerSelect,
      orderBy: { createdAt: 'asc' },
    });

    return payments;
  }

  // Submit payment (mark as paid)
  async submit(paymentId: string, dto: SubmitPaymentDto, userId: string) {
    const payment = await this.prisma.paymentRecord.findUnique({
      where: { id: paymentId },
      include: {
        player: { select: { userId: true } },
      },
    });

    if (!payment) {
      throw new NotFoundException('Payment record not found');
    }

    // Check if user is the player or the one who registered them
    const canSubmit =
      payment.player.userId === userId || payment.registeredByUserId === userId;

    if (!canSubmit) {
      throw new ForbiddenException(
        'Only the player or registrant can submit payment'
      );
    }

    // Check if payment can be submitted
    if (
      payment.status !== PaymentStatus.PENDING &&
      payment.status !== PaymentStatus.REJECTED
    ) {
      throw new BadRequestException(
        'Payment can only be submitted when status is PENDING or REJECTED'
      );
    }

    const updated = await this.prisma.paymentRecord.update({
      where: { id: paymentId },
      data: {
        paymentMethod: dto.paymentMethod,
        proofImageUrl: dto.proofImageUrl,
        proofNotes: dto.proofNotes,
        status: PaymentStatus.SUBMITTED,
        submittedAt: new Date(),
      },
      select: this.paymentSelect,
    });

    await this.syncRemindersForPayment(paymentId);
    void this.notifyProofSubmitted(payment, userId);

    return updated;
  }

  /** Tells whoever can confirm it: the host and co-hosts with FINANCE. */
  private async notifyProofSubmitted(
    payment: {
      id: string;
      hostId: string;
      sessionId: string;
      amount: number;
    },
    submitterId: string
  ) {
    const data = {
      action: 'payment_proof_submitted',
      sessionId: payment.sessionId,
      paymentId: payment.id,
      amount: payment.amount,
    };
    const { title, message } = storedPushText(data);
    const dedupeKey = `session:${payment.sessionId}:payment:${payment.id}:proof-submitted`;
    try {
      const recipients = await this.access.recipients(
        { id: payment.sessionId, hostId: payment.hostId },
        'FINANCE'
      );
      for (const userId of new Set(recipients)) {
        if (userId === submitterId) continue;
        await this.notifications.createForUser(
          userId,
          'PAYMENT',
          title,
          message,
          data,
          {
            // A resubmission after a rejection refreshes the same row. The
            // host keeps the key their existing rows already have.
            dedupeKey:
              userId === payment.hostId
                ? dedupeKey
                : `${dedupeKey}:user:${userId}`,
            conflictMode: 'COALESCE',
          }
        );
      }
    } catch (error) {
      this.logger.warn(
        `Payment proof notification failed: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  // Recompute PaymentReminder status from the current state of its linked payments.
  // Called after submit/approve/reject so reminders stay correct regardless of which
  // UI path (direct payment flow vs reminder flow) was used to change the payment.
  private async syncRemindersForPayment(paymentId: string) {
    const links = await this.prisma.paymentReminderPayment.findMany({
      where: { paymentId },
      select: { reminderId: true },
    });

    if (links.length === 0) return;

    const reminderIds = [...new Set(links.map((l) => l.reminderId))];

    for (const reminderId of reminderIds) {
      const reminder = await this.prisma.paymentReminder.findUnique({
        where: { id: reminderId },
        select: {
          status: true,
          payments: { select: { payment: { select: { status: true } } } },
        },
      });

      if (!reminder || reminder.status === PaymentReminderStatus.RESOLVED) {
        continue;
      }

      const paymentStatuses = reminder.payments.map((p) => p.payment.status);
      const allApproved = paymentStatuses.every(
        (s) => s === PaymentStatus.APPROVED
      );
      const anyRejected = paymentStatuses.some(
        (s) => s === PaymentStatus.REJECTED
      );
      const allSubmittedOrBeyond = paymentStatuses.every(
        (s) => s === PaymentStatus.SUBMITTED || s === PaymentStatus.APPROVED
      );

      let nextStatus: PaymentReminderStatus = reminder.status;
      if (allApproved) {
        nextStatus = PaymentReminderStatus.RESOLVED;
      } else if (anyRejected) {
        nextStatus = PaymentReminderStatus.PENDING;
      } else if (allSubmittedOrBeyond) {
        nextStatus = PaymentReminderStatus.AWAITING_CONFIRMATION;
      } else {
        nextStatus = PaymentReminderStatus.PENDING;
      }

      if (nextStatus !== reminder.status) {
        await this.prisma.paymentReminder.update({
          where: { id: reminderId },
          data: {
            status: nextStatus,
            resolvedAt:
              nextStatus === PaymentReminderStatus.RESOLVED ? new Date() : null,
          },
        });
      }
    }
  }

  // Approve payment (host)
  async approve(
    paymentId: string,
    dto: ApprovePaymentDto,
    userId: string,
    role?: string
  ) {
    const payment = await this.prisma.paymentRecord.findUnique({
      where: { id: paymentId },
      include: {
        session: {
          select: { id: true, hostId: true, status: true, name: true },
        },
        player: { select: { userId: true } },
      },
    });

    if (!payment) {
      throw new NotFoundException('Payment record not found');
    }

    // The ledger scope settles what is owed. Rewriting the amount is a billing
    // decision, like the fee config.
    const isAmountChanged =
      dto.amount !== undefined && dto.amount !== payment.amount;
    await this.access.assertAccess(
      payment.session,
      userId,
      role,
      isAmountChanged ? 'SESSION' : 'FINANCE',
      'payment.approve'
    );
    this.access.assertNotOwnRecord(payment.session.hostId, userId, role, [
      payment.player.userId,
      payment.registeredByUserId,
    ]);

    if (
      payment.status !== PaymentStatus.SUBMITTED &&
      payment.status !== PaymentStatus.PENDING &&
      payment.status !== PaymentStatus.APPROVED &&
      payment.status !== PaymentStatus.REJECTED
    ) {
      throw new BadRequestException(
        'Payment can only be approved when status is SUBMITTED, PENDING, APPROVED or REJECTED'
      );
    }

    const updated = await this.prisma.paymentRecord.update({
      where: { id: paymentId },
      data: {
        status: PaymentStatus.APPROVED,
        hostNotes: dto.hostNotes,
        approvedAt:
          payment.status === PaymentStatus.APPROVED
            ? payment.approvedAt
            : new Date(),
        approvedById:
          payment.status === PaymentStatus.APPROVED
            ? payment.approvedById
            : userId,
        rejectedAt: null, // Clear rejection date if approving
        ...(dto.amount !== undefined && { amount: dto.amount }),
        ...(dto.paymentMethod !== undefined && {
          paymentMethod: dto.paymentMethod,
        }),
      },
      select: this.paymentSelect,
    });

    await this.syncRemindersForPayment(paymentId);

    const payerId = payment.player.userId || payment.registeredByUserId;
    // Only a real change of status is news; saving an approved one again is not.
    const isNewlyApproved = payment.status !== PaymentStatus.APPROVED;
    if (payerId && payerId !== userId && isNewlyApproved) {
      void this.notifications
        .createForUser(
          payerId,
          'PAYMENT',
          'Đã xác nhận thu tiền',
          `Khoản thanh toán ${updated.amount.toLocaleString('vi-VN')}đ cho kèo "${payment.session.name || 'Badminton Session'}" đã được xác nhận là đã thu.`,
          {
            action: 'payment_collected',
            sessionId: payment.session.id,
            sessionName: payment.session.name || 'Badminton Session',
            paymentId: updated.id,
            amount: updated.amount,
          },
          {
            // A later round (resubmitted, then decided again) must notify again.
            dedupeKey: `session:${payment.session.id}:payment:${updated.id}:approved`,
            conflictMode: 'COALESCE',
          }
        )
        .catch((error: unknown) => {
          this.logger.warn(
            `Payment approve push failed: ${error instanceof Error ? error.message : String(error)}`
          );
        });
    }

    return updated;
  }

  // Reject payment (host)
  async reject(
    paymentId: string,
    dto: RejectPaymentDto,
    userId: string,
    role?: string
  ) {
    const payment = await this.prisma.paymentRecord.findUnique({
      where: { id: paymentId },
      include: {
        session: {
          select: { id: true, hostId: true, status: true, name: true },
        },
        player: { select: { userId: true } },
      },
    });

    if (!payment) {
      throw new NotFoundException('Payment record not found');
    }

    await this.access.assertAccess(
      payment.session,
      userId,
      role,
      'FINANCE',
      'payment.reject'
    );
    this.access.assertNotOwnRecord(payment.session.hostId, userId, role, [
      payment.player.userId,
      payment.registeredByUserId,
    ]);

    if (
      payment.status !== PaymentStatus.SUBMITTED &&
      payment.status !== PaymentStatus.PENDING &&
      payment.status !== PaymentStatus.APPROVED &&
      payment.status !== PaymentStatus.REJECTED
    ) {
      throw new BadRequestException(
        'Payment can only be rejected when status is SUBMITTED, PENDING, APPROVED or REJECTED'
      );
    }

    const updated = await this.prisma.paymentRecord.update({
      where: { id: paymentId },
      data: {
        status: PaymentStatus.REJECTED,
        hostNotes: dto.hostNotes,
        rejectedAt:
          payment.status === PaymentStatus.REJECTED
            ? payment.rejectedAt
            : new Date(),
        approvedAt: null, // Clear approval date if rejecting
        approvedById: null,
      },
      select: this.paymentSelect,
    });

    await this.syncRemindersForPayment(paymentId);

    const payerId = payment.player.userId || payment.registeredByUserId;
    const isNewlyRejected = payment.status !== PaymentStatus.REJECTED;
    if (payerId && payerId !== userId && isNewlyRejected) {
      void this.notifications
        .createForUser(
          payerId,
          'PAYMENT',
          'Minh chứng thanh toán bị từ chối',
          `Minh chứng thanh toán cho kèo "${payment.session.name || 'Badminton Session'}" đã bị từ chối.${dto.hostNotes ? ` Lý do: ${dto.hostNotes}` : ''}`,
          {
            action: 'payment_proof_rejected',
            sessionId: payment.session.id,
            sessionName: payment.session.name || 'Badminton Session',
            paymentId: updated.id,
            amount: updated.amount,
            ...(dto.hostNotes ? { hostNotes: dto.hostNotes } : {}),
          },
          {
            // A later round (resubmitted, then decided again) must notify again.
            dedupeKey: `session:${payment.session.id}:payment:${updated.id}:rejected`,
            conflictMode: 'COALESCE',
          }
        )
        .catch((error: unknown) => {
          this.logger.warn(
            `Payment reject push failed: ${error instanceof Error ? error.message : String(error)}`
          );
        });
    }

    return updated;
  }

  // Bulk approve payments
  async bulkApprove(dto: BulkApproveDto, userId: string, role?: string) {
    let approved = 0;
    let failed = 0;

    for (const paymentId of dto.paymentIds) {
      try {
        await this.approve(
          paymentId,
          { hostNotes: dto.hostNotes },
          userId,
          role
        );
        approved++;
      } catch {
        failed++;
      }
    }

    return { approved, failed };
  }

  // Get transaction summary for player (grouped by host)
  async getPlayerTransactionSummary(userId: string) {
    const payments = await this.prisma.paymentRecord.findMany({
      where: {
        OR: [{ player: { userId } }, { registeredByUserId: userId }],
        player: {
          registrationStatus: RegistrationStatus.APPROVED,
        },
        session: {
          status: { not: SessionStatus.CANCELLED },
          cancelledAt: null,
        },
      },
      select: {
        hostId: true,
        amount: true,
        status: true,
        session: {
          select: {
            host: {
              select: {
                id: true,
                name: true,
                image: true,
              },
            },
          },
        },
      },
    });

    // Group by host
    const hostMap = new Map<
      string,
      {
        hostId: string;
        hostName: string;
        totalSessions: Set<string>;
        totalAmount: number;
        paidAmount: number;
        pendingAmount: number;
      }
    >();

    for (const payment of payments) {
      const hostId = payment.hostId;
      const hostName = payment.session.host.name;

      if (!hostMap.has(hostId)) {
        hostMap.set(hostId, {
          hostId,
          hostName,
          totalSessions: new Set(),
          totalAmount: 0,
          paidAmount: 0,
          pendingAmount: 0,
        });
      }

      const summary = hostMap.get(hostId)!;
      summary.totalSessions.add(payment.hostId);
      summary.totalAmount += payment.amount;

      if (payment.status === PaymentStatus.APPROVED) {
        summary.paidAmount += payment.amount;
      } else {
        summary.pendingAmount += payment.amount;
      }
    }

    return Array.from(hostMap.values()).map((s) => ({
      ...s,
      totalSessions: s.totalSessions.size,
    }));
  }

  // Get transaction summary for host (grouped by user)
  async getHostTransactionSummary(hostId: string) {
    const payments = await this.prisma.paymentRecord.findMany({
      where: {
        hostId,
        player: {
          registrationStatus: RegistrationStatus.APPROVED,
        },
        session: {
          status: { not: SessionStatus.CANCELLED },
          cancelledAt: null,
        },
      },
      select: {
        amount: true,
        status: true,
        sessionId: true,
        registeredByUserId: true,
        player: {
          select: {
            userId: true,
            user: {
              select: {
                id: true,
                name: true,
                image: true,
              },
            },
          },
        },
      },
    });

    // Group by user
    const userMap = new Map<
      string,
      {
        userId: string;
        userName: string;
        userImage?: string;
        totalSessions: Set<string>;
        totalAmount: number;
        paidAmount: number;
        pendingAmount: number;
      }
    >();

    for (const payment of payments) {
      const userId =
        payment.player.userId || payment.registeredByUserId || 'guest';
      const user = payment.player.user;

      if (!userMap.has(userId)) {
        userMap.set(userId, {
          userId,
          userName: user?.name || 'Guest Player',
          userImage: user?.image || undefined,
          totalSessions: new Set(),
          totalAmount: 0,
          paidAmount: 0,
          pendingAmount: 0,
        });
      }

      const summary = userMap.get(userId)!;
      summary.totalSessions.add(payment.sessionId);
      summary.totalAmount += payment.amount;

      if (payment.status === PaymentStatus.APPROVED) {
        summary.paidAmount += payment.amount;
      } else {
        summary.pendingAmount += payment.amount;
      }
    }

    return Array.from(userMap.values()).map((s) => ({
      ...s,
      totalSessions: s.totalSessions.size,
    }));
  }

  // Get detailed transactions between player and specific host
  async getPlayerTransactionsWithHost(userId: string, hostId: string) {
    const host = await this.prisma.user.findUnique({
      where: { id: hostId },
      select: { id: true, name: true, image: true },
    });

    if (!host) {
      throw new NotFoundException('Host not found');
    }

    const payments = await this.prisma.paymentRecord.findMany({
      where: {
        hostId,
        OR: [{ player: { userId } }, { registeredByUserId: userId }],
        player: {
          registrationStatus: RegistrationStatus.APPROVED,
        },
        session: {
          status: { not: SessionStatus.CANCELLED },
          cancelledAt: null,
        },
      },
      select: {
        id: true,
        sessionId: true,
        amount: true,
        status: true,
        paymentMethod: true,
        submittedAt: true,
        approvedAt: true,
        rejectedAt: true,
        session: {
          select: {
            id: true,
            name: true,
            startTime: true,
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });

    // Calculate summary
    const summary = {
      totalAmount: payments.reduce((sum, p) => sum + p.amount, 0),
      paidAmount: payments
        .filter((p) => p.status === PaymentStatus.APPROVED)
        .reduce((sum, p) => sum + p.amount, 0),
      pendingAmount: payments
        .filter((p) => p.status !== PaymentStatus.APPROVED)
        .reduce((sum, p) => sum + p.amount, 0),
    };

    return {
      host,
      payments,
      summary,
    };
  }

  // Get detailed transactions between host and specific user
  async getHostTransactionsWithUser(hostId: string, targetUserId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: targetUserId },
      select: { id: true, name: true, image: true },
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }

    const payments = await this.prisma.paymentRecord.findMany({
      where: {
        hostId,
        OR: [
          { player: { userId: targetUserId } },
          { registeredByUserId: targetUserId },
        ],
      },
      select: {
        id: true,
        sessionId: true,
        amount: true,
        status: true,
        paymentMethod: true,
        hostNotes: true,
        submittedAt: true,
        approvedAt: true,
        rejectedAt: true,
        session: {
          select: {
            id: true,
            name: true,
            startTime: true,
            status: true,
            cancelledAt: true,
          },
        },
        player: {
          select: {
            id: true,
            name: true,
            registrationStatus: true,
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });

    // Filter out payments for rejected/cancelled registrations
    const billablePayments = payments.filter((p) => {
      if (p.session?.status === SessionStatus.CANCELLED) return false;
      if (p.session?.cancelledAt) return false;
      if (
        p.player?.registrationStatus &&
        p.player.registrationStatus !== RegistrationStatus.APPROVED
      ) {
        return false;
      }
      return true;
    });

    // Calculate summary
    const summary = {
      totalAmount: billablePayments.reduce((sum, p) => sum + p.amount, 0),
      paidAmount: billablePayments
        .filter((p) => p.status === PaymentStatus.APPROVED)
        .reduce((sum, p) => sum + p.amount, 0),
      pendingAmount: billablePayments
        .filter((p) => p.status !== PaymentStatus.APPROVED)
        .reduce((sum, p) => sum + p.amount, 0),
    };

    return {
      user,
      payments: billablePayments,
      summary,
    };
  }

  // Set split amount for a session (SPLIT_EVENLY fee type)
  async setSplitAmount(
    sessionId: string,
    totalAmount: number,
    userId: string,
    role?: string
  ) {
    // Verify session exists and user is the host
    const session = await this.prisma.session.findUnique({
      where: { id: sessionId },
      select: { id: true, hostId: true, status: true },
    });

    if (!session) {
      throw new NotFoundException('Session not found');
    }

    await this.access.assertAccess(
      session,
      userId,
      role,
      'SESSION',
      'payment.split'
    );

    // Verify session has SPLIT_EVENLY fee config
    const feeConfig = await this.prisma.sessionFeeConfig.findUnique({
      where: { sessionId },
      select: { feeType: true },
    });

    if (!feeConfig) {
      throw new NotFoundException('Fee config not found');
    }

    if (feeConfig.feeType !== FeeType.SPLIT_EVENLY) {
      throw new BadRequestException(
        'Can only set split amount for SPLIT_EVENLY fee type'
      );
    }

    // isJoined is only set by join-by-code, so counting it left out every
    // host-added and self-registered player.
    const playerCount = await this.prisma.player.count({
      where: {
        sessionId,
        registrationStatus: RegistrationStatus.APPROVED,
      },
    });

    if (playerCount === 0) {
      throw new BadRequestException('No players in session');
    }

    // Calculate amount per player
    const amountPerPlayer = Math.ceil(totalAmount / playerCount);

    // Update fee config
    await this.prisma.sessionFeeConfig.update({
      where: { sessionId },
      data: {
        splitTotal: totalAmount,
        splitPerPlayer: amountPerPlayer,
        splitMaleAmount: null,
        splitFemaleAmount: null,
      },
    });

    // Update what is still owed; collected money and club fees stay as billed
    await this.prisma.paymentRecord.updateMany({
      where: {
        sessionId,
        splitLocked: false,
        status: { not: PaymentStatus.APPROVED },
        player: {
          registrationStatus: RegistrationStatus.APPROVED,
          clubFeeApplied: false,
        },
      },
      data: { amount: amountPerPlayer },
    });

    // Return updated payments
    return this.prisma.paymentRecord.findMany({
      where: { sessionId },
      select: this.paymentWithPlayerSelect,
      orderBy: { createdAt: 'asc' },
    });
  }

  // Get payment statistics for a session
  async getSessionStats(sessionId: string, userId: string, role?: string) {
    // Verify session exists
    const session = await this.prisma.session.findUnique({
      where: { id: sessionId },
      select: { id: true, hostId: true, status: true },
    });

    if (!session) {
      throw new NotFoundException('Session not found');
    }

    await this.access.assertAccess(session, userId, role, 'FINANCE');

    // Get all payments for session
    const payments = await this.prisma.paymentRecord.findMany({
      where: { sessionId },
      select: {
        id: true,
        amount: true,
        status: true,
      },
    });

    // Calculate stats
    const stats = {
      totalPlayers: payments.length,
      totalAmount: payments.reduce((sum, p) => sum + p.amount, 0),
      paidAmount: payments
        .filter((p) => p.status === PaymentStatus.APPROVED)
        .reduce((sum, p) => sum + p.amount, 0),
      pendingAmount: payments
        .filter((p) => p.status !== PaymentStatus.APPROVED)
        .reduce((sum, p) => sum + p.amount, 0),
      pendingCount: payments.filter((p) => p.status === PaymentStatus.PENDING)
        .length,
      submittedCount: payments.filter(
        (p) => p.status === PaymentStatus.SUBMITTED
      ).length,
      approvedCount: payments.filter((p) => p.status === PaymentStatus.APPROVED)
        .length,
      rejectedCount: payments.filter((p) => p.status === PaymentStatus.REJECTED)
        .length,
    };

    return stats;
  }
}
