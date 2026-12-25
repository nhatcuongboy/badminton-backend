import { Injectable, Logger } from '@nestjs/common';
import { NotificationType, TournamentStatus } from '@prisma/client';
import { NotificationsService } from '../../notifications/notifications.service';
import { storedPushText } from '../../notifications/push-localization';
import { PrismaService } from '../../prisma/prisma.service';
import {
  distinctIds,
  tournamentOrganizerIds,
  tournamentParticipantIds,
} from './tournament-audience.helper';

/**
 * Tells players and applicants that a tournament will not happen. Best
 * effort: a failed notification never fails the organizer's action.
 */
@Injectable()
export class TournamentCancellationNotifierService {
  private readonly logger = new Logger(
    TournamentCancellationNotifierService.name
  );

  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService
  ) {}

  /**
   * Call before cancelling or deleting, run the result afterwards: deleting
   * takes the players with it. A tournament that already ended stays silent.
   * With no `actorId` nobody did this: the scheduler ran out of time, so the
   * organizers are told as well.
   */
  async prepare(
    tournament: { id: string; name: string; status: TournamentStatus },
    actorId: string | null,
    { deleted = false } = {}
  ): Promise<() => Promise<void>> {
    let userIds: string[] = [];
    if (
      tournament.status !== TournamentStatus.FINISHED &&
      tournament.status !== TournamentStatus.CANCELLED
    ) {
      await this.safely(async () => {
        userIds = await this.recipientIds(tournament.id, actorId);
      });
    }

    return () =>
      this.safely(async () => {
        if (userIds.length === 0) return;
        const data = {
          action: 'tournament_cancelled',
          tournamentName: tournament.name,
          ...(!deleted && { tournamentId: tournament.id }),
          ...(actorId === null && { cancelledAutomatically: 'true' }),
        };
        const { title, message } = storedPushText(data);
        await this.notifications.createManyForUsers(
          userIds,
          NotificationType.TOURNAMENT,
          title,
          message,
          data
        );
      });
  }

  private async recipientIds(tournamentId: string, actorId: string | null) {
    const [participants, organizers] = await Promise.all([
      tournamentParticipantIds(this.prisma, tournamentId),
      actorId === null ? tournamentOrganizerIds(this.prisma, tournamentId) : [],
    ]);
    return distinctIds([...participants, ...organizers]).filter(
      (id) => id !== actorId
    );
  }

  private async safely(work: () => Promise<void>) {
    try {
      await work();
    } catch (error) {
      this.logger.warn(
        `Tournament cancellation notification failed: ${String(error)}`
      );
    }
  }
}
