import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { SessionStatus } from '@prisma/client';
import { SessionsGateway } from '../sessions.gateway';
import { NotificationsService } from '../../notifications/notifications.service';
import { ClubsService } from '../../clubs/clubs.service';
import { PointsService } from '../../points/points.service';

/** Session status transitions: start, end, cancel and manual status changes. */
@Injectable()
export class SessionLifecycleService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly sessionsGateway: SessionsGateway,
    private readonly notificationsService: NotificationsService,
    private readonly clubsService: ClubsService,
    private readonly pointsService: PointsService
  ) {}

  async updateBulkStatus(sessionIds: string[], status: string) {
    const allowedStatuses: SessionStatus[] = [
      SessionStatus.PREPARING,
      SessionStatus.IN_PROGRESS,
      SessionStatus.FINISHED,
      SessionStatus.CANCELLED,
    ];
    if (!allowedStatuses.includes(status as SessionStatus)) {
      throw new BadRequestException('Invalid session status');
    }

    const startingIds =
      status === SessionStatus.IN_PROGRESS
        ? (
            await this.prisma.session.findMany({
              where: {
                id: { in: sessionIds },
                status: { not: SessionStatus.IN_PROGRESS },
              },
              select: { id: true },
            })
          ).map((session) => session.id)
        : [];

    // Club badges are announced once per session, on its move to FINISHED.
    const finishingIds =
      status === SessionStatus.FINISHED
        ? (
            await this.prisma.session.findMany({
              where: {
                id: { in: sessionIds },
                status: { not: SessionStatus.FINISHED },
                clubId: { not: null },
              },
              select: { id: true },
            })
          ).map((session) => session.id)
        : [];

    const { count } = await this.prisma.session.updateMany({
      where: { id: { in: sessionIds } },
      data: { status: status as SessionStatus },
    });

    for (const id of startingIds) {
      await this.restartWaitClocks(id);
    }

    sessionIds.forEach((id) => this.sessionsGateway.notifySessionUpdate(id));
    if (status === SessionStatus.FINISHED) {
      finishingIds.forEach(
        (id) => void this.clubsService.awardActivityBadges(id)
      );
    }

    return { count };
  }

  async updateStatus(id: string, status: string) {
    const existingSession = await this.prisma.session.findUnique({
      where: { id },
    });

    if (!existingSession) {
      throw new NotFoundException('Session not found');
    }

    const allowedStatuses: SessionStatus[] = [
      SessionStatus.PREPARING,
      SessionStatus.IN_PROGRESS,
      SessionStatus.FINISHED,
      SessionStatus.CANCELLED,
    ];
    if (!allowedStatuses.includes(status as SessionStatus)) {
      throw new BadRequestException('Invalid session status');
    }
    const session = await this.prisma.session.update({
      where: { id },
      data: { status: status as SessionStatus },
      include: {
        host: {
          select: {
            id: true,
            name: true,
            email: true,
          },
        },
      },
    });
    if (
      status === SessionStatus.IN_PROGRESS &&
      existingSession.status !== SessionStatus.IN_PROGRESS
    ) {
      await this.restartWaitClocks(id);
    }
    if (
      status === SessionStatus.FINISHED &&
      existingSession.status !== SessionStatus.FINISHED
    ) {
      void this.clubsService.awardActivityBadges(id);
    }

    this.sessionsGateway.notifySessionUpdate(id);
    return session;
  }

  /**
   * Cancel a PREPARING session. Notifies all approved players.
   */
  async cancel(id: string, userId: string, role: string) {
    const existingSession = await this.prisma.session.findUnique({
      where: { id },
      include: {
        players: {
          where: { registrationStatus: 'APPROVED' },
          select: { id: true, userId: true, name: true },
        },
      },
    });

    if (!existingSession) {
      throw new NotFoundException('Session not found');
    }

    if (existingSession.isCrawled) {
      throw new ForbiddenException(
        'Crawled (vãng lai) sessions are view-only and cannot be cancelled.'
      );
    }

    // Authorization check
    if (role !== 'ADMIN' && existingSession.hostId !== userId) {
      throw new ForbiddenException('Not authorized to cancel this session');
    }

    if (existingSession.status !== 'PREPARING') {
      throw new BadRequestException(
        'Only sessions in PREPARING status can be cancelled'
      );
    }

    const changed = await this.prisma.session.updateMany({
      where: { id, status: 'PREPARING' },
      data: {
        status: SessionStatus.CANCELLED,
        cancelledAt: new Date(),
      },
    });
    if (!changed.count) {
      throw new BadRequestException(
        'Only sessions in PREPARING status can be cancelled'
      );
    }
    const session = await this.prisma.session.findUniqueOrThrow({
      where: { id },
    });

    // Notify each approved player that the session was cancelled
    await this.notificationsService.createManyForUsers(
      existingSession.players.flatMap((player) =>
        player.userId ? [player.userId] : []
      ),
      'SESSION',
      'Session cancelled',
      `"${existingSession.name}" has been cancelled.`,
      {
        sessionId: id,
        sessionName: existingSession.name,
        action: 'session_cancelled',
        cancelledManually: 'true',
      },
      {
        dedupeKey: (recipientId) =>
          `session:${id}:cancelled:user:${recipientId}`,
      }
    );

    // Notify session room
    this.sessionsGateway.notifySessionUpdate(id);

    return session;
  }

  /**
   * Auto-start a session at its scheduled start time.
   * Uses scheduledStartTime as the actual startTime (not now),
   * so the session ends at the originally planned scheduledEndTime.
   * Called by the scheduler — does not throw for 0 players.
   */
  async autoStart(id: string) {
    const existingSession = await this.prisma.session.findUnique({
      where: { id },
    });

    if (!existingSession) {
      throw new NotFoundException('Session not found');
    }

    if (existingSession.status !== 'PREPARING') {
      throw new BadRequestException(
        'Session has already been started or finished'
      );
    }

    const now = new Date();

    // Use the original scheduled times so the session ends exactly as planned
    const startTime = existingSession.scheduledStartTime ?? now;
    const endTime =
      existingSession.scheduledEndTime ??
      new Date(
        startTime.getTime() + existingSession.sessionDuration * 60 * 1000
      );
    const gracePeriodEnd = new Date(endTime.getTime() + 30 * 60 * 1000);

    const changed = await this.prisma.session.updateMany({
      where: { id, status: 'PREPARING', autoStartedAt: null },
      data: {
        status: 'IN_PROGRESS',
        startTime,
        endTime,
        scheduledEndTime: endTime,
        gracePeriodEnd,
        autoStartedAt: now,
        // Reset end-warning flag for the new cycle
        endWarningSentAt: null,
      },
    });
    if (!changed.count) {
      throw new BadRequestException('Session has already been started');
    }
    await this.restartWaitClocks(id);
    const session = await this.prisma.session.findUniqueOrThrow({
      where: { id },
    });

    this.sessionsGateway.notifySessionUpdate(id);
    return session;
  }

  /**
   * Manual early start — called when the host taps "Start" before scheduledStartTime.
   * Uses `now` as the actual startTime, so endTime shifts forward by sessionDuration.
   * If called at or after scheduledStartTime, the session may already be IN_PROGRESS
   * due to auto-start, in which case this throws "already started".
   */
  async start(id: string) {
    const existingSession = await this.prisma.session.findUnique({
      where: { id },
      include: {
        _count: {
          select: {
            players: { where: { registrationStatus: 'APPROVED' as const } },
          },
        },
      },
    });

    if (!existingSession) {
      throw new NotFoundException('Session not found');
    }

    if (existingSession.isCrawled) {
      throw new ForbiddenException(
        'Crawled (vãng lai) sessions are view-only and cannot be started.'
      );
    }

    if (existingSession.status !== 'PREPARING') {
      throw new BadRequestException(
        'Session has already been started or finished'
      );
    }

    let computedEndTime = existingSession.endTime;
    if (!computedEndTime && existingSession.startTime) {
      computedEndTime = new Date(existingSession.startTime);
      computedEndTime.setMinutes(
        computedEndTime.getMinutes() + existingSession.sessionDuration
      );
    }

    if (computedEndTime && computedEndTime < new Date()) {
      throw new BadRequestException(
        'Cannot start a session that has already passed its end time'
      );
    }

    if (existingSession._count.players === 0) {
      throw new BadRequestException('Cannot start a session with no players');
    }

    const now = new Date();
    // Recalculate end time and grace period based on actual start
    const actualEndTime = new Date(
      now.getTime() + existingSession.sessionDuration * 60 * 1000
    );
    const gracePeriodEnd = new Date(actualEndTime.getTime() + 30 * 60 * 1000);

    const session = await this.prisma.session.update({
      where: { id },
      data: {
        status: 'IN_PROGRESS',
        startTime: now,
        endTime: actualEndTime,
        scheduledEndTime: actualEndTime,
        gracePeriodEnd,
        // Reset notification flags for fresh cycle
        endWarningSentAt: null,
      },
    });
    await this.restartWaitClocks(id);

    this.sessionsGateway.notifySessionUpdate(id);
    return session;
  }

  /**
   * Players get a `waitingSince` as soon as they join, even while the session
   * is PREPARING. Waiting only counts once play starts, so every running
   * clock restarts at the start instant. Nothing is banked into
   * totalWaitTime: time before the start was never real waiting.
   *
   * With autoCheckIn off, players the host has not checked in yet are paused
   * (INACTIVE) at the start instant instead; they get a clock again when the
   * host checks them in.
   */
  private async restartWaitClocks(sessionId: string) {
    const session = await this.prisma.session.findUnique({
      where: { id: sessionId },
      select: { autoCheckIn: true },
    });
    if (session && !session.autoCheckIn) {
      await this.prisma.player.updateMany({
        where: { sessionId, status: 'WAITING', checkedInAt: null },
        data: { status: 'INACTIVE', waitingSince: null, currentWaitTime: 0 },
      });
    }
    await this.prisma.player.updateMany({
      where: { sessionId, waitingSince: { not: null } },
      data: { waitingSince: new Date(), currentWaitTime: 0 },
    });
  }

  async end(id: string) {
    const sessionData = await this.prisma.session.findUnique({
      where: { id },
      include: {
        players: true,
        matches: {
          where: { status: 'IN_PROGRESS' },
          include: {
            players: true,
          },
        },
        courts: true,
      },
    });

    if (!sessionData) {
      throw new NotFoundException('Session not found');
    }

    if (sessionData.isCrawled) {
      throw new ForbiddenException(
        'Crawled (vãng lai) sessions are view-only and cannot be ended.'
      );
    }

    if (sessionData.status !== 'IN_PROGRESS') {
      throw new BadRequestException('Only in-progress sessions can be ended');
    }

    // This method is used as the "End & Finalize" action.
    // It works during both normal IN_PROGRESS and overtime (past scheduledEndTime).

    // Use transaction to ensure all operations succeed together
    const transactionResult = await this.prisma.$transaction(
      async (tx) => {
        await tx.$queryRawUnsafe(
          'SELECT pg_advisory_xact_lock(hashtext($1))::text AS lock_result',
          `session-end:${id}`
        );
        const current = await tx.session.findUnique({
          where: { id },
          select: { status: true },
        });
        if (current?.status !== 'IN_PROGRESS') {
          throw new BadRequestException(
            'Only in-progress sessions can be ended'
          );
        }

        // End all in-progress matches
        await tx.match.updateMany({
          where: {
            sessionId: id,
            status: 'IN_PROGRESS',
          },
          data: {
            status: 'FINISHED',
            endTime: new Date(),
          },
        });

        // Update players
        const playerUpdatePromises = sessionData.players.map(async (player) => {
          let updatedTotalWaitTime = player.totalWaitTime;

          // `currentWaitTime` is a stored counter that no longer advances on
          // its own (see wait-time.utils.ts) — derive the final stint from
          // `waitingSince`, same as the match-start flush in
          // courts.service.ts, rather than trusting the stale column.
          if (player.status === 'WAITING') {
            updatedTotalWaitTime += player.waitingSince
              ? Math.floor(
                  (Date.now() - new Date(player.waitingSince).getTime()) / 60000
                )
              : player.currentWaitTime;
          }

          return tx.player.update({
            where: { id: player.id },
            data: {
              status: 'FINISHED',
              currentWaitTime: 0,
              // Stop the clock, or a FINISHED row would keep "waiting".
              waitingSince: null,
              totalWaitTime: updatedTotalWaitTime,
              currentCourtId: null,
            },
          });
        });

        await Promise.all(playerUpdatePromises);

        // Update all courts
        await tx.court.updateMany({
          where: {
            sessionId: id,
          },
          data: {
            status: 'EMPTY',
            currentMatchId: null,
          },
        });

        // End session
        const session = await tx.session.update({
          where: { id },
          data: {
            status: 'FINISHED',
            endTime: new Date(),
          },
        });

        // Record club attendance
        await this.clubsService.recordAttendance(
          id,
          sessionData.players.map((p) => ({
            userId: p.userId || undefined,
            clubId: p.clubId || undefined,
          })),
          tx
        );

        // Generate session statistics
        const finalStats = await tx.player.findMany({
          where: {
            sessionId: id,
          },
          select: {
            id: true,
            playerNumber: true,
            name: true,
            matchesPlayed: true,
            totalWaitTime: true,
          },
          orderBy: {
            matchesPlayed: 'desc',
          },
        });

        return { session, statistics: { players: finalStats } };
      },
      {
        maxWait: 10000,
        timeout: 15000,
      }
    );

    this.sessionsGateway.notifySessionUpdate(id);

    // Ranking points: participation for everyone who played, plus host bonus.
    void this.pointsService.awardSessionCompletion(id);
    void this.clubsService.awardActivityBadges(id);

    return transactionResult;
  }
}
