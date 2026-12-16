import { Injectable } from '@nestjs/common';
import {
  MemberStatus,
  RegistrationStatus,
  SessionStatus,
} from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import {
  CLUB_ACTIVE_MEMBERS,
  CLUB_BADGE_RULES,
  CLUB_HERO_BADGE_CODES,
} from '../club-member-badges.constants';
import { toClubMemberActivityDto } from '../utils/club-member-activity.dto';
import {
  ClubMemberActivity,
  computeMemberActivity,
  rankTopMonth,
  vietnamWeekKey,
} from '../utils/club-member-badges.compute';
import {
  fromVietnamWallClock,
  toVietnamWallClock,
} from '../../common/utils/vn-time.utils';

interface AttendanceRow {
  userId: string | null;
  sessionId: string;
  checkedInAt: Date | null;
  matchesPlayed: number;
}

/**
 * Computes attendance and activity badges for club members on read, from the
 * session rosters themselves.
 *
 * Not from `ClubMember.attendanceCount`: that counter is only bumped for
 * players carrying `Player.clubId` (monthly fixed members and host-linked
 * profiles, not members who self-register) and only by the "end session"
 * action, never by a plain status change to FINISHED. Computing on read also
 * means rolling windows and streaks need no cron.
 */
@Injectable()
export class ClubMemberBadgesService {
  constructor(private readonly prisma: PrismaService) {}

  async getActivity(
    clubId: string,
    members: Array<{ userId: string; createdAt: Date }>,
    now = new Date()
  ): Promise<Map<string, ClubMemberActivity>> {
    const result = new Map<string, ClubMemberActivity>();
    if (members.length === 0) return result;

    // The club's "Hiện nhãn hoạt động" switch. Checked here, the one place
    // every badge flows through: member lists, the active-members card, the
    // card marks, profile badges and award notifications all go quiet.
    // Attendance numbers stay; they are facts, not badges.
    const club = await this.prisma.club.findUnique({
      where: { id: clubId },
      select: { showActivityBadges: true },
    });
    const showBadges = club?.showActivityBadges ?? true;

    const sessions = await this.prisma.session.findMany({
      where: { clubId, status: SessionStatus.FINISHED },
      select: {
        id: true,
        startTime: true,
        scheduledStartTime: true,
        endTime: true,
        createdAt: true,
      },
    });
    const sessionDate = new Map(
      sessions.map((s) => [
        s.id,
        s.startTime ?? s.scheduledStartTime ?? s.endTime ?? s.createdAt,
      ])
    );
    const sessionIds = [...sessionDate.keys()];
    const lastMonth = this.previousVietnamMonth(now);
    const lastMonthIds = sessionIds.filter((id) => {
      const t = sessionDate.get(id)!.getTime();
      return t >= lastMonth.start.getTime() && t < lastMonth.end.getTime();
    });

    const [tracked, memberRows, monthRows, activeMemberIds] = sessionIds.length
      ? await Promise.all([
          this.trackedSessionIds(sessionIds),
          this.attendanceRows(sessionIds, {
            in: members.map((m) => m.userId),
          }),
          lastMonthIds.length
            ? this.attendanceRows(lastMonthIds, { not: null })
            : Promise.resolve([]),
          this.activeMemberIds(clubId),
        ])
      : [new Set<string>(), [], [], new Set<string>()];

    // A session where the host checked people in or ran matches tells us who
    // actually came; elsewhere every approved registrant counts, as before.
    const attended = (row: AttendanceRow) =>
      !tracked.has(row.sessionId) ||
      row.checkedInAt !== null ||
      row.matchesPlayed > 0;

    const byUser = new Map<string, Set<string>>();
    for (const row of memberRows) {
      if (!row.userId || !attended(row)) continue;
      const set = byUser.get(row.userId) ?? new Set<string>();
      set.add(row.sessionId);
      byUser.set(row.userId, set);
    }

    const topMonth =
      activeMemberIds.size >= CLUB_BADGE_RULES.topMonthMinMembers
        ? rankTopMonth(
            this.monthCounts(monthRows, activeMemberIds, attended),
            lastMonth.period
          )
        : new Map<string, { rank: number; period: string }>();

    const clubSessionDates = [...sessionDate.values()];
    const ctx = {
      now,
      clubSessionDates,
      clubWeeksDesc: [...new Set(clubSessionDates.map(vietnamWeekKey))].sort(
        (a, b) => b - a
      ),
      topMonth,
    };
    for (const member of members) {
      const ids = byUser.get(member.userId) ?? new Set<string>();
      const activity = computeMemberActivity(
        ctx,
        { userId: member.userId, joinedAt: member.createdAt },
        [...ids].map((id) => sessionDate.get(id)!)
      );
      result.set(
        member.userId,
        showBadges ? activity : { ...activity, badges: [], progress: [] }
      );
    }
    return result;
  }

  /**
   * The club's most active members for the Giới thiệu card: holders of a
   * tier, top-month or streak badge, most sessions in the last 90 days
   * first. `items` is empty below `CLUB_ACTIVE_MEMBERS.minMembers`.
   */
  async getActiveMembers(clubId: string) {
    const members = await this.prisma.clubMember.findMany({
      where: { clubId, status: MemberStatus.ACTIVE },
      select: {
        id: true,
        role: true,
        userId: true,
        createdAt: true,
        user: {
          select: { name: true, image: true, gender: true, level: true },
        },
      },
    });
    const activity = await this.getActivity(clubId, members);
    const qualifying = members
      .map((m) => ({ member: m, activity: activity.get(m.userId)! }))
      .filter(({ activity: a }) =>
        a.badges.some((b) => CLUB_ACTIVE_MEMBERS.codes.includes(b.code))
      )
      .sort(
        (x, y) =>
          y.activity.attended90d - x.activity.attended90d ||
          y.activity.streakWeeks - x.activity.streakWeeks ||
          y.activity.attendanceCount - x.activity.attendanceCount ||
          (x.member.user.name ?? '').localeCompare(y.member.user.name ?? '')
      );
    const shown =
      qualifying.length >= CLUB_ACTIVE_MEMBERS.minMembers
        ? qualifying.slice(0, CLUB_ACTIVE_MEMBERS.limit)
        : [];
    return {
      total: qualifying.length,
      items: shown.map(({ member: m, activity: a }) => ({
        id: m.id,
        role: m.role,
        userId: m.userId,
        name: m.user.name,
        image: m.user.image,
        gender: m.user.gender,
        level: m.user.level,
        createdAt: m.createdAt,
        ...toClubMemberActivityDto(a),
      })),
    };
  }

  /**
   * userId → the one top-tier badge (`CLUB_HERO_BADGE_CODES`) of each active
   * member who holds one, for the marks on session player cards.
   */
  async getHeroBadges(clubId: string) {
    const members = await this.prisma.clubMember.findMany({
      where: { clubId, status: MemberStatus.ACTIVE },
      select: { userId: true, createdAt: true },
    });
    const activity = await this.getActivity(clubId, members);
    const items: Array<
      ClubMemberActivity['badges'][number] & { userId: string }
    > = [];
    for (const [userId, a] of activity) {
      const hero = a.badges.find((b) => CLUB_HERO_BADGE_CODES.includes(b.code));
      if (hero) items.push({ userId, ...hero });
    }
    return { items };
  }

  /**
   * [userId]'s badges in each club, for the profile's Nhóm tab. One
   * computation per club: a user is in a handful of clubs, not hundreds.
   */
  async getBadgesForUser(
    userId: string,
    memberships: Array<{ clubId: string; createdAt: Date }>
  ): Promise<Map<string, ClubMemberActivity['badges']>> {
    const entries = await Promise.all(
      memberships.map(async ({ clubId, createdAt }) => {
        const activity = await this.getActivity(clubId, [
          { userId, createdAt },
        ]);
        return [clubId, activity.get(userId)?.badges ?? []] as const;
      })
    );
    return new Map(entries);
  }

  private attendanceRows(
    sessionIds: string[],
    userId: { in: string[] } | { not: null }
  ): Promise<AttendanceRow[]> {
    return this.prisma.player.findMany({
      where: {
        sessionId: { in: sessionIds },
        userId,
        registrationStatus: RegistrationStatus.APPROVED,
      },
      select: {
        userId: true,
        sessionId: true,
        checkedInAt: true,
        matchesPlayed: true,
      },
    });
  }

  private async trackedSessionIds(sessionIds: string[]): Promise<Set<string>> {
    const rows = await this.prisma.player.findMany({
      where: {
        sessionId: { in: sessionIds },
        OR: [{ checkedInAt: { not: null } }, { matchesPlayed: { gt: 0 } }],
      },
      select: { sessionId: true },
      distinct: ['sessionId'],
    });
    return new Set(rows.map((r) => r.sessionId));
  }

  private async activeMemberIds(clubId: string): Promise<Set<string>> {
    const rows = await this.prisma.clubMember.findMany({
      where: { clubId, status: MemberStatus.ACTIVE },
      select: { userId: true },
    });
    return new Set(rows.map((r) => r.userId));
  }

  private monthCounts(
    rows: AttendanceRow[],
    memberIds: Set<string>,
    attended: (row: AttendanceRow) => boolean
  ) {
    const seen = new Set<string>();
    const counts = new Map<string, { sessions: number; matches: number }>();
    for (const row of rows) {
      if (!row.userId || !memberIds.has(row.userId) || !attended(row)) continue;
      const key = `${row.userId}:${row.sessionId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const c = counts.get(row.userId) ?? { sessions: 0, matches: 0 };
      c.sessions++;
      c.matches += row.matchesPlayed;
      counts.set(row.userId, c);
    }
    return counts;
  }

  /** Last calendar month in Vietnam time, as UTC instants plus `YYYY-MM`. */
  private previousVietnamMonth(now: Date) {
    const vn = toVietnamWallClock(now);
    const year = vn.getUTCFullYear();
    const month = vn.getUTCMonth();
    const start = fromVietnamWallClock(new Date(Date.UTC(year, month - 1, 1)));
    const end = fromVietnamWallClock(new Date(Date.UTC(year, month, 1)));
    const startVn = toVietnamWallClock(start);
    const period = `${startVn.getUTCFullYear()}-${String(
      startVn.getUTCMonth() + 1
    ).padStart(2, '0')}`;
    return { start, end, period };
  }
}
