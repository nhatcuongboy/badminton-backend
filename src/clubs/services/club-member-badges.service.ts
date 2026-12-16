import { Injectable } from '@nestjs/common';
import {
  MemberStatus,
  RegistrationStatus,
  SessionStatus,
} from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { CLUB_BADGE_RULES } from '../club-member-badges.constants';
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
      result.set(
        member.userId,
        computeMemberActivity(
          ctx,
          { userId: member.userId, joinedAt: member.createdAt },
          [...ids].map((id) => sessionDate.get(id)!)
        )
      );
    }
    return result;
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
