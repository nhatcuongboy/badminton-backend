import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import {
  MemberStatus,
  NotificationType,
  RegistrationStatus,
  SessionStatus,
} from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { NotificationsService } from '../../notifications/notifications.service';
import {
  CLUB_BADGE_AWARDS,
  ClubBadgeCode,
} from '../club-member-badges.constants';
import { ClubMemberBadgesService } from './club-member-badges.service';
import {
  ClubMemberActivity,
  ClubMemberBadge,
} from '../utils/club-member-badges.compute';
import {
  VN_TIME_ZONE,
  fromVietnamWallClock,
  toVietnamWallClock,
} from '../../common/utils/vn-time.utils';

const DAY_MS = 24 * 60 * 60 * 1000;

/** Codes announced when a session finishes, strongest first. */
const SESSION_AWARD_ORDER: ClubBadgeCode[] = [
  'PILLAR',
  'DEDICATED',
  'MILESTONE',
  'STREAK',
];

interface ClubRef {
  id: string;
  name: string;
  slug: string | null;
}

/**
 * Tells members when they earn a club activity badge.
 *
 * Badges are computed on read, so nothing stores "already announced". The
 * notification's `dedupeKey` does: one key per (club, member, badge[, value]),
 * and `createForUser` skips the push when the key exists. At most one badge
 * notification per member per finished session, the strongest one not yet
 * announced.
 *
 * The push copy is generic ("you earned a new badge at {clubName}"): badge
 * names live in the app's ARB files only, and the in-app inbox row and the
 * celebration sheet render them from `data.code`.
 */
@Injectable()
export class ClubBadgeAwardsService {
  private readonly logger = new Logger(ClubBadgeAwardsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly badges: ClubMemberBadgesService,
    private readonly notifications: NotificationsService
  ) {}

  /** Call without awaiting once a session is FINISHED; never throws. */
  async awardForSession(sessionId: string, now = new Date()): Promise<void> {
    try {
      const session = await this.prisma.session.findUnique({
        where: { id: sessionId },
        select: {
          status: true,
          club: { select: { id: true, name: true, slug: true } },
        },
      });
      const club = session?.club;
      if (!club || session.status !== SessionStatus.FINISHED) return;

      const players = await this.prisma.player.findMany({
        where: {
          sessionId,
          userId: { not: null },
          registrationStatus: RegistrationStatus.APPROVED,
        },
        select: { userId: true },
      });
      const userIds = [...new Set(players.map((p) => p.userId!))];
      const members = await this.prisma.clubMember.findMany({
        where: {
          clubId: club.id,
          status: MemberStatus.ACTIVE,
          userId: { in: userIds },
        },
        select: { userId: true, createdAt: true },
      });
      const activity = await this.badges.getActivity(club.id, members, now);

      for (const member of members) {
        const candidates = this.sessionCandidates(
          activity.get(member.userId),
          now
        );
        await this.notifyFirstNew(club, member.userId, candidates);
      }
    } catch (error) {
      this.logger.error(
        `Badge awards failed for session ${sessionId}`,
        error instanceof Error ? error.stack : String(error)
      );
    }
  }

  /**
   * Announces last month's top attendees on the 1st. Runs on every
   * instance; the dedupe key keeps it to one notification per member.
   */
  @Cron('0 9 1 * *', { timeZone: VN_TIME_ZONE })
  async awardTopMonth(now = new Date()): Promise<void> {
    try {
      const vn = toVietnamWallClock(now);
      const start = fromVietnamWallClock(
        new Date(Date.UTC(vn.getUTCFullYear(), vn.getUTCMonth() - 1, 1))
      );
      const end = fromVietnamWallClock(
        new Date(Date.UTC(vn.getUTCFullYear(), vn.getUTCMonth(), 1))
      );
      const clubs = await this.prisma.club.findMany({
        where: {
          sessions: {
            some: {
              status: SessionStatus.FINISHED,
              OR: [
                { startTime: { gte: start, lt: end } },
                {
                  startTime: null,
                  scheduledStartTime: { gte: start, lt: end },
                },
              ],
            },
          },
        },
        select: { id: true, name: true, slug: true },
      });

      for (const club of clubs) {
        const members = await this.prisma.clubMember.findMany({
          where: { clubId: club.id, status: MemberStatus.ACTIVE },
          select: { userId: true, createdAt: true },
        });
        const activity = await this.badges.getActivity(club.id, members, now);
        for (const [userId, a] of activity) {
          const top = a.badges.find((b) => b.code === 'TOP_MONTH');
          if (top) await this.notifyFirstNew(club, userId, [top]);
        }
      }
    } catch (error) {
      this.logger.error(
        'Top-month badge awards failed',
        error instanceof Error ? error.stack : String(error)
      );
    }
  }

  /** Badges a just-finished session may have earned, strongest first. */
  private sessionCandidates(
    activity: ClubMemberActivity | undefined,
    now: Date
  ): ClubMemberBadge[] {
    if (!activity) return [];
    const isNew = (badge: ClubMemberBadge) => {
      switch (badge.code) {
        case 'MILESTONE':
          return (
            !!badge.earnedAt &&
            now.getTime() - badge.earnedAt.getTime() <=
              CLUB_BADGE_AWARDS.milestoneFreshDays * DAY_MS
          );
        case 'STREAK':
          return (CLUB_BADGE_AWARDS.streakWeeks as readonly number[]).includes(
            badge.value ?? 0
          );
        default:
          return SESSION_AWARD_ORDER.includes(badge.code);
      }
    };
    return activity.badges
      .filter(isNew)
      .sort(
        (a, b) =>
          SESSION_AWARD_ORDER.indexOf(a.code) -
          SESSION_AWARD_ORDER.indexOf(b.code)
      );
  }

  private dedupeKey(clubId: string, userId: string, badge: ClubMemberBadge) {
    const suffix =
      badge.code === 'TOP_MONTH'
        ? `:${badge.period}`
        : badge.code === 'MILESTONE' || badge.code === 'STREAK'
          ? `:${badge.value}`
          : '';
    return `club_badge:${clubId}:${userId}:${badge.code}${suffix}`;
  }

  private async notifyFirstNew(
    club: ClubRef,
    userId: string,
    candidates: ClubMemberBadge[]
  ): Promise<void> {
    if (candidates.length === 0) return;
    const keys = candidates.map((b) => this.dedupeKey(club.id, userId, b));
    const sent = await this.prisma.notification.findMany({
      where: { dedupeKey: { in: keys } },
      select: { dedupeKey: true },
    });
    const sentKeys = new Set(sent.map((n) => n.dedupeKey));
    const index = keys.findIndex((key) => !sentKeys.has(key));
    if (index < 0) return;
    const badge = candidates[index];

    await this.notifications.createForUser(
      userId,
      NotificationType.CLUB,
      'Bạn vừa nhận nhãn hoạt động mới',
      `Nhãn mới tại nhóm "${club.name}". Mở để xem và chia sẻ.`,
      {
        action: 'club_badge_earned',
        clubId: club.id,
        clubSlug: club.slug,
        clubName: club.name,
        code: badge.code,
        value: badge.value ?? null,
        period: badge.period ?? null,
      },
      { dedupeKey: keys[index] }
    );
  }
}
