import {
  CLUB_BADGE_PRIORITY,
  CLUB_BADGE_RULES as R,
  ClubBadgeCode,
} from '../club-member-badges.constants';
import { toVietnamWallClock } from '../../common/utils/vn-time.utils';

const DAY_MS = 24 * 60 * 60 * 1000;

export interface ClubMemberBadge {
  code: ClubBadgeCode;
  /** Streak weeks, top-month rank, milestone sessions or tenure years. */
  value?: number;
  /** `YYYY-MM` of the month a TOP_MONTH badge was earned in. */
  period?: string;
  earnedAt?: Date;
}

/** How far a member is from the next tier or milestone. */
export interface ClubBadgeProgress {
  code: Extract<ClubBadgeCode, 'DEDICATED' | 'PILLAR' | 'MILESTONE'>;
  current: number;
  target: number;
}

export interface ClubMemberActivity {
  attendanceCount: number;
  lastAttendedAt: Date | null;
  attended90d: number;
  clubSessions90d: number;
  streakWeeks: number;
  /** Highest display priority first: clients show `badges[0]` on rows. */
  badges: ClubMemberBadge[];
  progress: ClubBadgeProgress[];
}

/** Monday 00:00 Vietnam time of [date]'s week, as a comparable number. */
export function vietnamWeekKey(date: Date): number {
  const vn = toVietnamWallClock(date);
  const mondayOffset = (vn.getUTCDay() + 6) % 7;
  return (
    Date.UTC(vn.getUTCFullYear(), vn.getUTCMonth(), vn.getUTCDate()) -
    mondayOffset * DAY_MS
  );
}

/**
 * Consecutive club weeks attended, newest first. Weeks the club played no
 * session (Tết, a court closure) are not in [clubWeeksDesc], so they neither
 * count nor break the streak. The current week is skipped while the member
 * has not played yet: it is not over.
 */
export function computeStreakWeeks(
  clubWeeksDesc: number[],
  memberWeeks: Set<number>,
  now: Date
): number {
  const currentWeek = vietnamWeekKey(now);
  let streak = 0;
  for (const week of clubWeeksDesc) {
    if (week > currentWeek) continue;
    if (memberWeeks.has(week)) {
      streak++;
    } else if (week === currentWeek && streak === 0) {
      continue;
    } else {
      break;
    }
  }
  return streak;
}

export interface ClubActivityContext {
  now: Date;
  /** Finished club session dates, any order. */
  clubSessionDates: Date[];
  clubWeeksDesc: number[];
  /** userId → { rank, period } for last month's top attendees. */
  topMonth: Map<string, { rank: number; period: string }>;
}

/** Badges and progress for one member, from the dates they attended. */
export function computeMemberActivity(
  ctx: ClubActivityContext,
  member: { userId: string; joinedAt: Date },
  attendedDates: Date[]
): ClubMemberActivity {
  const { now } = ctx;
  const dates = [...attendedDates].sort((a, b) => a.getTime() - b.getTime());
  const total = dates.length;
  const windowStart = now.getTime() - R.tierWindowDays * DAY_MS;
  const clubSessions90d = ctx.clubSessionDates.filter(
    (d) => d.getTime() >= windowStart
  ).length;
  const attended90d = dates.filter((d) => d.getTime() >= windowStart).length;
  const streakWeeks = computeStreakWeeks(
    ctx.clubWeeksDesc,
    new Set(dates.map(vietnamWeekKey)),
    now
  );

  const ranked: Array<ClubMemberBadge & { priority: number }> = [];
  const progress: ClubBadgeProgress[] = [];

  const top = ctx.topMonth.get(member.userId);
  if (top) {
    ranked.push({
      code: 'TOP_MONTH',
      value: top.rank,
      period: top.period,
      priority: CLUB_BADGE_PRIORITY.TOP_MONTH,
    });
  }

  if (clubSessions90d >= R.tierMinClubSessions) {
    const target = (rule: { ratio: number; minSessions: number }) =>
      Math.max(rule.minSessions, Math.ceil(rule.ratio * clubSessions90d));
    const pillarTarget = target(R.pillar);
    const dedicatedTarget = target(R.dedicated);
    if (attended90d >= pillarTarget) {
      ranked.push({ code: 'PILLAR', priority: CLUB_BADGE_PRIORITY.PILLAR });
    } else if (attended90d >= dedicatedTarget) {
      ranked.push({
        code: 'DEDICATED',
        priority: CLUB_BADGE_PRIORITY.DEDICATED,
      });
      progress.push({
        code: 'PILLAR',
        current: attended90d,
        target: pillarTarget,
      });
    } else {
      progress.push({
        code: 'DEDICATED',
        current: attended90d,
        target: dedicatedTarget,
      });
    }
  }

  if (streakWeeks >= R.streakMinWeeks) {
    ranked.push({
      code: 'STREAK',
      value: streakWeeks,
      priority:
        streakWeeks >= R.streakStrongWeeks
          ? CLUB_BADGE_PRIORITY.STREAK_STRONG
          : CLUB_BADGE_PRIORITY.STREAK,
    });
  }

  const milestone = [...R.milestones].reverse().find((m) => total >= m);
  if (milestone) {
    const earnedAt = dates[milestone - 1];
    const isFresh =
      now.getTime() - earnedAt.getTime() <= R.milestoneFreshDays * DAY_MS;
    ranked.push({
      code: 'MILESTONE',
      value: milestone,
      earnedAt,
      priority: isFresh
        ? CLUB_BADGE_PRIORITY.MILESTONE_FRESH
        : CLUB_BADGE_PRIORITY.MILESTONE,
    });
  }
  const nextMilestone = R.milestones.find((m) => total < m);
  if (nextMilestone) {
    progress.push({ code: 'MILESTONE', current: total, target: nextMilestone });
  }

  const memberDays = (now.getTime() - member.joinedAt.getTime()) / DAY_MS;
  const years = Math.floor(memberDays / 365.25);
  if (years >= 1) {
    ranked.push({
      code: 'TENURE',
      value: years,
      priority: CLUB_BADGE_PRIORITY.TENURE,
    });
  } else if (memberDays <= R.newcomerDays) {
    ranked.push({ code: 'NEWCOMER', priority: CLUB_BADGE_PRIORITY.NEWCOMER });
  }

  ranked.sort((a, b) => a.priority - b.priority);
  return {
    attendanceCount: total,
    lastAttendedAt: total > 0 ? dates[total - 1] : null,
    attended90d,
    clubSessions90d,
    streakWeeks,
    badges: ranked.map(({ priority: _priority, ...badge }) => badge),
    progress,
  };
}

/**
 * Competition ranking ("1, 1, 3") of last month's attendance: more sessions
 * first, then more matches. Members under the floor are not ranked.
 */
export function rankTopMonth(
  counts: Map<string, { sessions: number; matches: number }>,
  period: string
): Map<string, { rank: number; period: string }> {
  const eligible = [...counts.entries()]
    .filter(([, c]) => c.sessions >= R.topMonthMinSessions)
    .sort(([, a], [, b]) => b.sessions - a.sessions || b.matches - a.matches);
  const result = new Map<string, { rank: number; period: string }>();
  eligible.forEach(([userId, c], index) => {
    const prev = index > 0 ? eligible[index - 1] : null;
    const rank =
      prev && prev[1].sessions === c.sessions && prev[1].matches === c.matches
        ? result.get(prev[0])!.rank
        : index + 1;
    if (rank <= R.topMonthRanks) result.set(userId, { rank, period });
  });
  return result;
}
