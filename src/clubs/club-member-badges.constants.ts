/**
 * Club member activity badges: every threshold and the display priority live
 * here, so tuning a rule is a one-file change. The app and web render badges
 * by `code` (names come from their translation files), so renaming a badge
 * never touches this file and adding a code needs both clients updated.
 *
 * See vmito_app docs/CLUB_BADGES.md for the product rules.
 */
export const CLUB_BADGE_CODES = [
  'TOP_MONTH',
  'PILLAR',
  'DEDICATED',
  'STREAK',
  'MILESTONE',
  'TENURE',
  'NEWCOMER',
] as const;

export type ClubBadgeCode = (typeof CLUB_BADGE_CODES)[number];

export const CLUB_BADGE_RULES = {
  /** Rolling window for the attendance tiers. */
  tierWindowDays: 90,
  /** A club with fewer finished sessions in the window gets no tier badges. */
  tierMinClubSessions: 5,
  /**
   * Tiers are a share of the club's own sessions, because one club plays
   * weekly and another daily; the floor stops a tiny club handing out
   * "Trụ cột" for three visits.
   */
  dedicated: { ratio: 0.5, minSessions: 5 },
  pillar: { ratio: 0.75, minSessions: 8 },

  /** Consecutive club weeks (Mon–Sun, Vietnam time) with ≥ 1 attendance. */
  streakMinWeeks: 4,
  /** A streak this long outranks the "Chăm chỉ" tier in the single slot. */
  streakStrongWeeks: 8,

  /** Top attendance of the previous calendar month, frozen on the 1st. */
  topMonthRanks: 3,
  topMonthMinSessions: 4,
  topMonthMinMembers: 10,

  milestones: [10, 25, 50, 100, 200, 365, 500],
  /** A milestone earned this recently outranks streaks and tenure. */
  milestoneFreshDays: 14,

  newcomerDays: 30,
} as const;

/**
 * Lower = shown first. A client shows `badges[0]` on list rows, so this order
 * decides the one badge a member is known by.
 */
export const CLUB_BADGE_PRIORITY = {
  TOP_MONTH: 0,
  PILLAR: 1,
  STREAK_STRONG: 2,
  DEDICATED: 3,
  MILESTONE_FRESH: 4,
  STREAK: 5,
  MILESTONE: 6,
  TENURE: 7,
  NEWCOMER: 8,
} as const;

/** "Thành viên tích cực" card on the club's Giới thiệu tab. */
export const CLUB_ACTIVE_MEMBERS = {
  /** A member qualifies by holding any of these. */
  codes: ['TOP_MONTH', 'PILLAR', 'DEDICATED', 'STREAK'] as ClubBadgeCode[],
  /**
   * Fewer qualifying members and the card is hidden (`items: []`): one or
   * two names read as a spotlight on individuals, not a lively club.
   */
  minMembers: 3,
  limit: 5,
};

/**
 * Badges shown as a small mark on session player cards (host roster, court
 * waiting list) — the top tier only, so a dense grid stays readable.
 */
export const CLUB_HERO_BADGE_CODES: ClubBadgeCode[] = ['TOP_MONTH', 'PILLAR'];

/** When a member is notified of a newly earned badge. */
export const CLUB_BADGE_AWARDS = {
  /** Streak lengths worth a notification; others are earned silently. */
  streakWeeks: [4, 8, 12, 26, 52],
  /**
   * A milestone is "new" when its session finished this recently, so the
   * first evaluation after deploy does not announce a 25-session milestone
   * reached months ago.
   */
  milestoneFreshDays: 2,
} as const;
