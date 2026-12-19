import { Injectable, Logger } from '@nestjs/common';
import {
  NotificationType,
  RegistrationStatus,
  SessionStatus,
} from '@prisma/client';
import { NotificationsService } from '../../notifications/notifications.service';
import { storedPushText } from '../../notifications/push-localization';
import { PrismaService } from '../../prisma/prisma.service';

interface SessionSchedule {
  id: string;
  name: string | null;
  status: SessionStatus;
  startTime: Date | null;
  endTime: Date | null;
  venueId: string | null;
  location: string | null;
}

/**
 * Tells players when a host moves or deletes a session they signed up for.
 * Best effort: a failed notification never fails the host's action.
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
      await this.send(await this.playerIds(after.id, actorId), {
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
        select: { id: true, name: true },
      });
      for (const session of sessions) {
        pending.push({
          name: session.name ?? '',
          userIds: await this.playerIds(session.id, actorId),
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

  private async playerIds(sessionId: string, actorId?: string) {
    const players = await this.prisma.player.findMany({
      where: {
        sessionId,
        userId: { not: null },
        registrationStatus: {
          in: [RegistrationStatus.APPROVED, RegistrationStatus.PENDING],
        },
      },
      select: { userId: true },
    });
    return players
      .map((player) => player.userId)
      .filter((id): id is string => !!id && id !== actorId);
  }

  private async send(userIds: string[], data: Record<string, string>) {
    if (userIds.length === 0) return;
    const { title, message } = storedPushText(data);
    await this.notifications.createManyForUsers(
      userIds,
      NotificationType.SESSION,
      title,
      message,
      data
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
