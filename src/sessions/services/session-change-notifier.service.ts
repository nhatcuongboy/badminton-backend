import { Injectable, Logger } from '@nestjs/common';
import {
  NotificationType,
  RegistrationStatus,
  SessionStatus,
} from '@prisma/client';
import {
  CreateManyForUsersOptions,
  NotificationsService,
} from '../../notifications/notifications.service';
import { storedPushText } from '../../notifications/push-localization';
import { PrismaService } from '../../prisma/prisma.service';

interface SessionRef {
  id: string;
  name: string | null;
  hostId: string;
}

interface SessionSchedule extends SessionRef {
  status: SessionStatus;
  startTime: Date | null;
  endTime: Date | null;
  venueId: string | null;
  location: string | null;
}

/**
 * Tells the people of a session what happens to it: it moves, is cancelled or
 * deleted, is about to start, or starts. Best effort: a failed notification
 * never fails the action behind it.
 */
@Injectable()
export class SessionChangeNotifierService {
  private readonly logger = new Logger(SessionChangeNotifierService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService
  ) {}

  /** Only an upcoming session: a running one is already in front of them. */
  async scheduleChanged(
    before: SessionSchedule,
    after: SessionSchedule,
    actorId: string
  ): Promise<void> {
    if (before.status !== SessionStatus.PREPARING) return;
    const moved =
      before.startTime?.getTime() !== after.startTime?.getTime() ||
      before.endTime?.getTime() !== after.endTime?.getTime() ||
      before.venueId !== after.venueId ||
      before.location !== after.location;
    if (!moved) return;

    await this.safely(async () => {
      await this.send(await this.everyoneIn(after, actorId), {
        action: 'session_schedule_changed',
        sessionId: after.id,
        sessionName: after.name ?? '',
      });
    });
  }

  /**
   * Call before deleting, run the result afterwards: the players are gone once
   * the sessions are. Finished, cancelled and past sessions stay silent.
   */
  async prepareDeletion(
    sessionIds: string[],
    actorId?: string
  ): Promise<() => Promise<void>> {
    const pending: { name: string; userIds: string[] }[] = [];
    await this.safely(async () => {
      const sessions = await this.prisma.session.findMany({
        where: {
          id: { in: sessionIds },
          status: SessionStatus.PREPARING,
          OR: [{ endTime: null }, { endTime: { gt: new Date() } }],
        },
        select: { id: true, name: true, hostId: true },
      });
      for (const session of sessions) {
        pending.push({
          name: session.name ?? '',
          userIds: await this.everyoneIn(session, actorId),
        });
      }
    });

    return () =>
      this.safely(async () => {
        for (const { name, userIds } of pending) {
          // No `sessionId`: there is nothing left to open.
          await this.send(userIds, {
            action: 'session_cancelled',
            cancelledManually: 'true',
            sessionName: name,
          });
        }
      });
  }

  async cancelled(session: SessionRef, actorId: string): Promise<void> {
    await this.sendCancelled(session, actorId, { cancelledManually: 'true' });
  }

  /** The scheduler tells the host itself, with its own wording. */
  async cancelledAutomatically(session: SessionRef): Promise<void> {
    await this.sendCancelled(session, session.hostId, {});
  }

  /**
   * The host started it by hand. Same notice and key as the scheduler's own
   * start, so a player never gets both.
   */
  async started(session: SessionRef, actorId?: string): Promise<void> {
    await this.safely(async () => {
      await this.send(
        await this.approvedPlayers(session, actorId),
        {
          action: 'session_auto_started',
          sessionId: session.id,
          sessionName: session.name ?? '',
        },
        {
          dedupeKey: (userId) =>
            `session:${session.id}:auto-started:user:${userId}`,
        }
      );
    });
  }

  /**
   * Safe to repeat for the same start time. A session that moves gets a fresh
   * reminder for its new time.
   */
  async startingSoon(session: SessionRef, startsAt: Date): Promise<void> {
    await this.safely(async () => {
      await this.send(
        await this.approvedPlayers(session),
        {
          action: 'player_start_reminder',
          sessionId: session.id,
          sessionName: session.name ?? '',
        },
        {
          dedupeKey: (userId) =>
            `session:${session.id}:player-start-reminder:${startsAt.getTime()}:user:${userId}`,
        }
      );
    });
  }

  /** For the endpoints that set a status directly. Call with the old row. */
  async statusChanged(
    before: SessionRef & { status: SessionStatus },
    status: SessionStatus,
    actorId: string
  ): Promise<void> {
    if (before.status !== SessionStatus.PREPARING) return;
    if (status === SessionStatus.IN_PROGRESS) {
      await this.started(before, actorId);
    } else if (status === SessionStatus.CANCELLED) {
      await this.cancelled(before, actorId);
    }
  }

  private async sendCancelled(
    session: SessionRef,
    skipUserId: string,
    extra: Record<string, string>
  ) {
    await this.safely(async () => {
      await this.send(
        await this.everyoneIn(session, skipUserId),
        {
          action: 'session_cancelled',
          sessionId: session.id,
          sessionName: session.name ?? '',
          ...extra,
        },
        {
          dedupeKey: (userId) =>
            `session:${session.id}:cancelled:user:${userId}`,
        }
      );
    });
  }

  /**
   * Host, co-hosts, players and those still waiting for approval, minus
   * whoever made the change.
   */
  private async everyoneIn(
    session: { id: string; hostId: string },
    actorId?: string
  ) {
    const [players, managers] = await Promise.all([
      this.playerIds(session.id, [
        RegistrationStatus.APPROVED,
        RegistrationStatus.PENDING,
      ]),
      this.prisma.sessionManager.findMany({
        where: { sessionId: session.id },
        select: { userId: true },
      }),
    ]);
    const ids = [session.hostId, ...managers.map((m) => m.userId), ...players];
    return [...new Set(ids)].filter((id) => id !== actorId);
  }

  /** The host has their own start notices, so never as a player too. */
  private async approvedPlayers(session: SessionRef, actorId?: string) {
    const ids = await this.playerIds(session.id, [RegistrationStatus.APPROVED]);
    return ids.filter((id) => id !== session.hostId && id !== actorId);
  }

  private async playerIds(sessionId: string, statuses: RegistrationStatus[]) {
    const players = await this.prisma.player.findMany({
      where: {
        sessionId,
        userId: { not: null },
        registrationStatus: { in: statuses },
      },
      select: { userId: true },
    });
    return players.flatMap((player) => (player.userId ? [player.userId] : []));
  }

  private async send(
    userIds: string[],
    data: Record<string, string>,
    options?: CreateManyForUsersOptions
  ) {
    if (userIds.length === 0) return;
    const { title, message } = storedPushText(data);
    await this.notifications.createManyForUsers(
      userIds,
      NotificationType.SESSION,
      title,
      message,
      data,
      options
    );
  }

  private async safely(work: () => Promise<void>) {
    try {
      await work();
    } catch (error) {
      this.logger.warn(`Session change notification failed: ${String(error)}`);
    }
  }
}
