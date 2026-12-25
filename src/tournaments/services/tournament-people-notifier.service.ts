import { Injectable, Logger } from '@nestjs/common';
import {
  MatchStatus,
  NotificationType,
  TournamentStatus,
} from '@prisma/client';
import { NotificationsService } from '../../notifications/notifications.service';
import { storedPushText } from '../../notifications/push-localization';
import { PrismaService } from '../../prisma/prisma.service';

/** An organizer assigns one referee to many matches in a row. */
const REPEAT_QUIET_MS = 10 * 60 * 1000;

const REFEREE_ACTIONS = [
  'tournament_referee_assigned',
  'tournament_referee_unassigned',
] as const;
type RefereeAction = (typeof REFEREE_ACTIONS)[number];

type PeopleAction =
  | RefereeAction
  | 'tournament_manager_added'
  | 'tournament_manager_removed'
  | 'tournament_player_added';

/**
 * Tells one person that their own part in a tournament changed. Best effort:
 * a failed notification never fails the organizer's action.
 */
@Injectable()
export class TournamentPeopleNotifierService {
  private readonly logger = new Logger(TournamentPeopleNotifierService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService
  ) {}

  /** Managers work on drafts as well, so this does not wait for publishing. */
  async managerAdded(tournamentId: string, userId: string, actorId: string) {
    await this.managerChanged(
      tournamentId,
      userId,
      actorId,
      'tournament_manager_added'
    );
  }

  async managerRemoved(tournamentId: string, userId: string, actorId: string) {
    await this.managerChanged(
      tournamentId,
      userId,
      actorId,
      'tournament_manager_removed'
    );
  }

  /** An organizer put this account in the tournament, without a request. */
  async playerAdded(tournamentId: string, userId: string, actorId: string) {
    if (userId === actorId) return;
    await this.safely(async () => {
      const tournament = await this.loadOpenTournament(tournamentId);
      if (tournament) {
        await this.send(userId, tournament, 'tournament_player_added');
      }
    });
  }

  /**
   * Call after saving, with the umpire ids from before and after. Results are
   * in for a finished match, so nobody has to turn up for it any more.
   */
  async refereeChanged(
    match: { status: MatchStatus; refereeId: string | null },
    refereeId: string | null,
    tournamentId: string,
    actorId: string
  ) {
    if (match.refereeId === refereeId) return;
    if (match.status === MatchStatus.FINISHED) return;

    await this.safely(async () => {
      const umpires = await this.prisma.tournamentUmpire.findMany({
        where: {
          id: { in: [match.refereeId, refereeId].filter((id) => id !== null) },
        },
        select: { id: true, userId: true },
      });
      const userOf = (id: string | null) =>
        umpires.find((umpire) => umpire.id === id)?.userId;
      const previous = userOf(match.refereeId);
      const next = userOf(refereeId);
      if (previous === next) return;

      const tournament = await this.loadOpenTournament(tournamentId);
      if (!tournament) return;
      const changes: [string | null | undefined, RefereeAction][] = [
        [previous, 'tournament_referee_unassigned'],
        [next, 'tournament_referee_assigned'],
      ];
      for (const [userId, action] of changes) {
        if (!userId || userId === actorId) continue;
        if (await this.saysTheSame(userId, tournament.id, action)) continue;
        await this.send(userId, tournament, action);
      }
    });
  }

  private async managerChanged(
    tournamentId: string,
    userId: string,
    actorId: string,
    action: PeopleAction
  ) {
    if (userId === actorId) return;
    await this.safely(async () => {
      const tournament = await this.loadTournament(tournamentId);
      if (tournament) await this.send(userId, tournament, action);
    });
  }

  /**
   * Whether the last referee notice is recent, unread and of this kind. Only
   * the last one counts: assigned, removed, then assigned again must end on
   * "assigned".
   */
  private async saysTheSame(
    userId: string,
    tournamentId: string,
    action: RefereeAction
  ) {
    const last = await this.prisma.notification.findFirst({
      where: {
        userId,
        createdAt: { gte: new Date(Date.now() - REPEAT_QUIET_MS) },
        AND: [
          { data: { path: ['tournamentId'], equals: tournamentId } },
          {
            OR: REFEREE_ACTIONS.map((value) => ({
              data: { path: ['action'], equals: value },
            })),
          },
        ],
      },
      orderBy: { createdAt: 'desc' },
      select: { isRead: true, data: true },
    });
    if (!last || last.isRead) return false;
    return (last.data as { action?: string } | null)?.action === action;
  }

  private loadTournament(id: string) {
    return this.prisma.tournament.findUnique({
      where: { id },
      select: { id: true, name: true, status: true, isPublished: true },
    });
  }

  /** Players and referees cannot open a draft, or act on one that ended. */
  private async loadOpenTournament(id: string) {
    const tournament = await this.loadTournament(id);
    const isOpen =
      tournament?.isPublished &&
      (tournament.status === TournamentStatus.PREPARING ||
        tournament.status === TournamentStatus.IN_PROGRESS);
    return isOpen ? tournament : null;
  }

  private async send(
    userId: string,
    tournament: { id: string; name: string },
    action: PeopleAction
  ) {
    const data = {
      action,
      tournamentId: tournament.id,
      tournamentName: tournament.name,
    };
    const { title, message } = storedPushText(data);
    await this.notifications.createForUser(
      userId,
      NotificationType.TOURNAMENT,
      title,
      message,
      data
    );
  }

  private async safely(work: () => Promise<void>) {
    try {
      await work();
    } catch (error) {
      this.logger.warn(`Tournament role notification failed: ${String(error)}`);
    }
  }
}
