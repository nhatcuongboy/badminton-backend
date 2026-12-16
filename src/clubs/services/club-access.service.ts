import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import {
  MemberRole,
  MemberStatus,
  PlayerProfileStatus,
  Role,
} from '@prisma/client';

/** Club management permission checks and lookups shared by the club services. */
@Injectable()
export class ClubAccessService {
  constructor(private readonly prisma: PrismaService) {}

  async ensureManagedClub(clubId: string, hostId: string, userRole?: Role) {
    const club = await this.prisma.club.findFirst({
      where: {
        id: clubId,
        ...(userRole === Role.ADMIN
          ? {}
          : {
              OR: [
                { hostId },
                {
                  members: {
                    some: {
                      userId: hostId,
                      role: MemberRole.ADMIN,
                      status: MemberStatus.ACTIVE,
                    },
                  },
                },
              ],
            }),
      },
      select: { id: true },
    });

    if (!club) {
      throw new NotFoundException('Club not found');
    }

    return club;
  }

  /**
   * Join-request review (list, detail, approve, reject). Wider than
   * [ensureManagedClub]: club MODERATORs review requests too, matching the
   * set `/clubs/my/join-requests`, the reviewer badge and the new-request push
   * already reach. Everything else a manager does stays ADMIN-only.
   */
  async ensureCanReviewJoinRequests(
    clubId: string,
    userId: string,
    userRole?: Role
  ) {
    const club = await this.prisma.club.findFirst({
      where: {
        id: clubId,
        ...(userRole === Role.ADMIN
          ? {}
          : {
              OR: [
                { hostId: userId },
                {
                  members: {
                    some: {
                      userId,
                      role: { in: [MemberRole.ADMIN, MemberRole.MODERATOR] },
                      status: MemberStatus.ACTIVE,
                    },
                  },
                },
              ],
            }),
      },
      select: { id: true },
    });

    if (!club) {
      throw new NotFoundException('Club not found');
    }

    return club;
  }

  /**
   * Role hierarchy for member mutations (remove, change role). Being a club
   * manager is not enough on its own: nobody may touch the owner's row, a
   * manager may not act on themselves (leaving goes through `/leave`), and
   * only the owner or a system admin may act on another club ADMIN.
   */
  async ensureCanManageMember(
    clubId: string,
    actorId: string,
    targetUserId: string,
    userRole?: Role
  ) {
    await this.ensureManagedClub(clubId, actorId, userRole);
    const club = await this.prisma.club.findUniqueOrThrow({
      where: { id: clubId },
      select: { hostId: true },
    });
    const member = await this.prisma.clubMember.findUnique({
      where: { clubId_userId: { clubId, userId: targetUserId } },
    });
    if (!member) {
      throw new NotFoundException('Member not found in this club');
    }
    if (targetUserId === club.hostId) {
      throw new ForbiddenException('The club owner cannot be changed');
    }
    if (targetUserId === actorId) {
      throw new BadRequestException('You cannot change your own membership');
    }
    const isOwnerOrSystemAdmin =
      userRole === Role.ADMIN || club.hostId === actorId;
    if (member.role === MemberRole.ADMIN && !isOwnerOrSystemAdmin) {
      throw new ForbiddenException(
        'Only the club owner can change another admin'
      );
    }
    return member;
  }

  // ===========================================
  // Invite link
  // ===========================================

  matchesInvite(stored: string | undefined, given: string): boolean {
    return !!stored && stored === given.trim().toUpperCase();
  }

  /** Counts guest roster profiles that still represent a standalone person.
   * Promoted or archived profiles must not inflate a club's member count. */
  async getActiveGuestProfileCounts(clubIds: readonly string[]) {
    const ids = [...new Set(clubIds)];
    if (ids.length === 0) return new Map<string, number>();

    const counts = await this.prisma.hostPlayerProfile.groupBy({
      by: ['clubId'],
      where: {
        clubId: { in: ids },
        status: PlayerProfileStatus.ACTIVE,
        linkedUserId: null,
      },
      _count: { _all: true },
    });

    return new Map(
      counts
        .filter((count): count is typeof count & { clubId: string } =>
          Boolean(count.clubId)
        )
        .map((count) => [count.clubId, count._count._all])
    );
  }
}
