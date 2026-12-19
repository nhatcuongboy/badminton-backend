import { Injectable, Logger } from '@nestjs/common';
import {
  NotificationType,
  TournamentRegistrationStatus,
  TournamentStatus,
} from '@prisma/client';
import { NotificationsService } from '../../notifications/notifications.service';
import { storedPushText } from '../../notifications/push-localization';
import { PrismaService } from '../../prisma/prisma.service';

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
   */
  async prepare(
    tournament: { id: string; name: string; status: TournamentStatus },
    actorId: string,
    { deleted = false } = {}
  ): Promise<() => Promise<void>> {
    let userIds: string[] = [];
    if (
      tournament.status !== TournamentStatus.FINISHED &&
      tournament.status !== TournamentStatus.CANCELLED
    ) {
      await this.safely(async () => {
        userIds = await this.participantIds(tournament.id, actorId);
      });
    }

    return () =>
      this.safely(async () => {
        if (userIds.length === 0) return;
        const data = {
          action: 'tournament_cancelled',
          tournamentName: tournament.name,
          ...(!deleted && { tournamentId: tournament.id }),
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

  private async participantIds(tournamentId: string, actorId: string) {
    const [players, applicants] = await Promise.all([
      this.prisma.tournamentPlayer.findMany({
        where: { tournamentId, userId: { not: null } },
        select: { userId: true },
      }),
      this.prisma.tournamentRegistrationRequest.findMany({
        where: { tournamentId, status: TournamentRegistrationStatus.PENDING },
        select: { userId: true },
      }),
    ]);
    return [...players, ...applicants]
      .map((row) => row.userId)
      .filter((id): id is string => !!id && id !== actorId);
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
