import { ClubMemberActivity } from './club-member-badges.compute';

/**
 * Activity fields merged into each member of the club member lists.
 * `attendanceCount` / `lastAttendedAt` keep their old names so installed app
 * versions read the corrected numbers unchanged; `badges` and `activity` are
 * additive.
 */
export function toClubMemberActivityDto(activity?: ClubMemberActivity) {
  return {
    attendanceCount: activity?.attendanceCount ?? 0,
    lastAttendedAt: activity?.lastAttendedAt ?? null,
    badges: activity?.badges ?? [],
    activity: activity
      ? {
          attended90d: activity.attended90d,
          clubSessions90d: activity.clubSessions90d,
          streakWeeks: activity.streakWeeks,
          progress: activity.progress,
        }
      : null,
  };
}
