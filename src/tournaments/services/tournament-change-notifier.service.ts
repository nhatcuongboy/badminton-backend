import { Injectable, Logger } from '@nestjs/common';
import {
  MatchStatus,
  NotificationType,
  TournamentStatus,
} from '@prisma/client';
import { NotificationsService } from '../../notifications/notifications.service';
import { storedPushText } from '../../notifications/push-localization';
import { PrismaService } from '../../prisma/prisma.service';
import {
  distinctIds,
  tournamentParticipantIds,
} from './tournament-audience.helper';

/**
 * An organizer edits a schedule in many small saves. While a player still has
 * an unread notice this recent, another one would say nothing new.
 */
const REPEAT_QUIET_MS = 10 * 60 * 1000;

const OPEN_STATUSES: TournamentStatus[] = [
  TournamentStatus.PREPARING,
  TournamentStatus.IN_PROGRESS,
];

type ChangeAction =
  | 'tournament_details_changed'
  | 'tournament_schedule_changed';

/** Run once the change is saved; compares with what was there before. */
type NotifyIfChanged = () => Promise<void>;

/**
 * Tells players when a published tournament moves, or when their own matches
 * get a new time or court. Best effort: a failed notification never fails the
 * organizer's action.
 */
@Injectable()
export class TournamentChangeNotifierService {
  private readonly logger = new Logger(TournamentChangeNotifierService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService
  ) {}

  /** Dates and main venue. A first venue is setup, not a move. */
  async prepareDetails(
    tournamentId: string,
    actorId?: string
  ): Promise<NotifyIfChanged> {
    const before = await this.safely(() => this.loadDetails(tournamentId));

    return async () => {
      await this.safely(async () => {
        const after = await this.loadDetails(tournamentId);
        if (!before || !after) return;
        const venue = before.tournamentVenues[0]?.id;
        const moved =
          before.startDate.getTime() !== after.startDate.getTime() ||
          before.endDate.getTime() !== after.endDate.getTime() ||
          (!!venue && venue !== after.tournamentVenues[0]?.id);
        if (!moved) return;
        await this.send(
          after,
          await tournamentParticipantIds(this.prisma, tournamentId),
          'tournament_details_changed',
          actorId
        );
      });
    };
  }

  /**
   * Only matches that end up with a start time count: clearing a schedule is
   * the first half of building a new one.
   */
  async prepareMatches(
    matchIds: string[],
    actorId?: string
  ): Promise<NotifyIfChanged> {
    const before = await this.safely(() => this.loadMatches(matchIds));

    return async () => {
      await this.safely(async () => {
        if (!before) return;
        const previous = new Map(before.map((match) => [match.id, match]));
        const moved = (await this.loadMatches(matchIds)).filter((match) => {
          const old = previous.get(match.id);
          return (
            !!old &&
            match.status === MatchStatus.SCHEDULED &&
            !!match.startTime &&
            (old.startTime?.getTime() !== match.startTime.getTime() ||
              old.courtId !== match.courtId)
          );
        });
        if (moved.length === 0) return;
        await this.send(
          moved[0].category.tournament,
          distinctIds(moved.flatMap((match) => this.playersOf(match))),
          'tournament_schedule_changed',
          actorId
        );
      });
    };
  }

  private loadDetails(tournamentId: string) {
    return this.prisma.tournament.findUnique({
      where: { id: tournamentId },
      select: {
        id: true,
        name: true,
        status: true,
        isPublished: true,
        startDate: true,
        endDate: true,
        tournamentVenues: {
          where: { isPrimary: true },
          select: { id: true },
          take: 1,
        },
      },
    });
  }

  private loadMatches(matchIds: string[]) {
    return this.prisma.categoryMatch.findMany({
      where: { id: { in: matchIds } },
      select: {
        id: true,
        status: true,
        startTime: true,
        courtId: true,
        category: {
          select: {
            tournament: {
              select: { id: true, name: true, status: true, isPublished: true },
            },
          },
        },
        participants: {
          select: {
            categoryRegistration: {
              select: {
                player: { select: { userId: true } },
                pair: {
                  select: {
                    members: {
                      select: { player: { select: { userId: true } } },
                    },
                  },
                },
              },
            },
          },
        },
      },
    });
  }

  private playersOf(
    match: Awaited<ReturnType<typeof this.loadMatches>>[number]
  ) {
    return match.participants.flatMap(({ categoryRegistration }) => [
      categoryRegistration.player?.userId,
      ...(categoryRegistration.pair?.members.map((m) => m.player.userId) ?? []),
    ]);
  }

  private async send(
    tournament: {
      id: string;
      name: string;
      status: TournamentStatus;
      isPublished: boolean;
    },
    userIds: string[],
    action: ChangeAction,
    actorId?: string
  ) {
    if (!tournament.isPublished) return;
    if (!OPEN_STATUSES.includes(tournament.status)) return;

    const recipients = userIds.filter((id) => id !== actorId);
    if (recipients.length === 0) return;
    const alreadyTold = await this.prisma.notification.findMany({
      where: {
        userId: { in: recipients },
        isRead: false,
        createdAt: { gte: new Date(Date.now() - REPEAT_QUIET_MS) },
        AND: [
          { data: { path: ['action'], equals: action } },
          { data: { path: ['tournamentId'], equals: tournament.id } },
        ],
      },
      select: { userId: true },
    });
    const skip = new Set(alreadyTold.map((row) => row.userId));

    const data = {
      action,
      tournamentId: tournament.id,
      tournamentName: tournament.name,
    };
    const { title, message } = storedPushText(data);
    await this.notifications.createManyForUsers(
      recipients.filter((id) => !skip.has(id)),
      NotificationType.TOURNAMENT,
      title,
      message,
      data
    );
  }

  private async safely<T>(work: () => Promise<T>): Promise<T | undefined> {
    try {
      return await work();
    } catch (error) {
      this.logger.warn(
        `Tournament change notification failed: ${String(error)}`
      );
      return undefined;
    }
  }
}
