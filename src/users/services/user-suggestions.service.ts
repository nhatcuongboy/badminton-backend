import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';

/** Why a player is suggested; the app words each one. */
export type UserSuggestionReason =
  | 'PLAYED_TOGETHER'
  | 'SAME_CLUB'
  | 'SIMILAR_LEVEL';

export interface UserSuggestion {
  id: string;
  name: string;
  image: string | null;
  level: number | null;
  reason: UserSuggestionReason;
  sharedCount?: number;
  clubName?: string;
}

/** How many of the viewer's past sessions decide who they played with. */
const HISTORY_SIZE = 50;
/** Window for "active recently" in the similar-level fallback. */
const ACTIVE_WINDOW_DAYS = 30;

/**
 * "Gợi ý cho bạn" on the app's player search screen. Tiers, in order:
 * people the viewer actually played with (most shared sessions first),
 * members of the viewer's clubs, then recently active players near the
 * viewer's level — the last one exists so a brand-new account still sees
 * someone. Exclusions match `UsersService.searchPublic`.
 */
@Injectable()
export class UserSuggestionsService {
  constructor(private readonly prisma: PrismaService) {}

  async suggest(viewerId: string, limit: number): Promise<UserSuggestion[]> {
    const hiddenIds = await this.hiddenIds(viewerId);
    const picked = new Map<string, Omit<UserSuggestion, keyof UserCard>>();
    const take = (
      userId: string | null,
      entry: Omit<UserSuggestion, keyof UserCard>
    ) => {
      if (!userId || hiddenIds.has(userId) || picked.has(userId)) return;
      if (picked.size < limit * 2) picked.set(userId, entry);
    };

    for (const row of await this.playedTogether(viewerId)) {
      take(row.userId, {
        reason: 'PLAYED_TOGETHER',
        sharedCount: row.count,
      });
    }
    if (picked.size < limit) {
      for (const row of await this.sameClub(viewerId)) {
        take(row.userId, { reason: 'SAME_CLUB', clubName: row.clubName });
      }
    }
    if (picked.size < limit) {
      for (const userId of await this.similarLevel(viewerId, hiddenIds)) {
        take(userId, { reason: 'SIMILAR_LEVEL' });
      }
    }

    // Over-fetch above so deleted accounts dropped here still leave `limit`.
    const users = await this.prisma.user.findMany({
      where: {
        id: { in: [...picked.keys()] },
        NOT: { email: { startsWith: 'deleted_' } },
      },
      select: { id: true, name: true, image: true, level: true },
    });
    const byId = new Map(users.map((u) => [u.id, u]));
    const data: UserSuggestion[] = [];
    for (const [id, entry] of picked) {
      const user = byId.get(id);
      if (!user) continue;
      data.push({ ...user, name: user.name ?? '', ...entry });
      if (data.length >= limit) break;
    }
    return data;
  }

  private async hiddenIds(viewerId: string): Promise<Set<string>> {
    const blocks = await this.prisma.userBlock.findMany({
      where: { OR: [{ blockerId: viewerId }, { blockedId: viewerId }] },
      select: { blockerId: true, blockedId: true },
    });
    const ids = new Set<string>([viewerId]);
    for (const block of blocks) {
      ids.add(block.blockerId);
      ids.add(block.blockedId);
    }
    return ids;
  }

  private async playedTogether(viewerId: string) {
    const history = await this.prisma.player.findMany({
      where: {
        userId: viewerId,
        registrationStatus: 'APPROVED',
        session: { status: { in: ['FINISHED', 'IN_PROGRESS'] } },
      },
      select: { sessionId: true },
      orderBy: { joinedAt: 'desc' },
      take: HISTORY_SIZE,
    });
    if (history.length === 0) return [];
    const rows = await this.prisma.player.groupBy({
      by: ['userId'],
      where: {
        sessionId: { in: history.map((h) => h.sessionId) },
        registrationStatus: 'APPROVED',
        userId: { not: null },
        NOT: { userId: viewerId },
      },
      _count: { _all: true },
    });
    return rows
      .map((r) => ({ userId: r.userId, count: r._count._all }))
      .sort((a, b) => b.count - a.count);
  }

  private async sameClub(viewerId: string) {
    const memberships = await this.prisma.clubMember.findMany({
      where: { userId: viewerId, status: 'ACTIVE' },
      select: { clubId: true },
    });
    if (memberships.length === 0) return [];
    const members = await this.prisma.clubMember.findMany({
      where: {
        clubId: { in: memberships.map((m) => m.clubId) },
        status: 'ACTIVE',
        NOT: { userId: viewerId },
      },
      select: { userId: true, club: { select: { name: true } } },
      orderBy: [{ lastAttendedAt: { sort: 'desc', nulls: 'last' } }],
      take: 100,
    });
    return members.map((m) => ({ userId: m.userId, clubName: m.club.name }));
  }

  private async similarLevel(
    viewerId: string,
    hiddenIds: Set<string>
  ): Promise<string[]> {
    const viewer = await this.prisma.user.findUnique({
      where: { id: viewerId },
      select: { level: true },
    });
    const since = new Date(Date.now() - ACTIVE_WINDOW_DAYS * 86_400_000);
    const level = viewer?.level;
    // Levels 9/10 (BEGINNER_-/+) sit outside the 1–8 run, so "±1" is only
    // meaningful for the contiguous range; beginners match each other and 1.
    const levels =
      level == null
        ? null
        : level >= 9
          ? [9, 10, 1]
          : [level - 1, level, level + 1].filter((l) => l >= 1);
    const rows = await this.prisma.player.groupBy({
      by: ['userId'],
      where: {
        registrationStatus: 'APPROVED',
        joinedAt: { gte: since },
        userId: { not: null, notIn: [...hiddenIds] },
        ...(levels ? { user: { level: { in: levels } } } : {}),
      },
      _count: { _all: true },
      orderBy: { _count: { userId: 'desc' } },
      take: 50,
    });
    return rows.map((r) => r.userId!).filter(Boolean);
  }
}

type UserCard = Pick<UserSuggestion, 'id' | 'name' | 'image' | 'level'>;
