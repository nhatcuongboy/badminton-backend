import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import {
  Prisma,
  MemberRole,
  MemberStatus,
  Role,
  NotificationType,
} from '@prisma/client';
import { NotificationsService } from '../../notifications/notifications.service';
import { ClubAccessService } from './club-access.service';
import { ClubChangeNotifierService } from './club-change-notifier.service';
import { ClubMemberBadgesService } from './club-member-badges.service';
import { toClubMemberActivityDto } from '../utils/club-member-activity.dto';

/** Club membership management: members, roles, leaving. */
@Injectable()
export class ClubMembersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly notificationsService: NotificationsService,
    private readonly clubAccess: ClubAccessService,
    private readonly memberBadges: ClubMemberBadgesService,
    private readonly changeNotifier: ClubChangeNotifierService
  ) {}

  /**
   * Leave a club
   */
  async leaveClub(clubId: string, userId: string) {
    const club = await this.prisma.club.findUnique({
      where: { id: clubId },
    });

    if (!club) {
      throw new NotFoundException('Club not found');
    }

    // Check if host is trying to leave
    if (club.hostId === userId) {
      throw new BadRequestException('Club owner cannot leave the club');
    }

    const member = await this.prisma.clubMember.findUnique({
      where: {
        clubId_userId: { clubId, userId },
      },
    });

    if (!member) {
      throw new NotFoundException('You are not a member of this club');
    }

    await this.prisma.clubMember.delete({
      where: { id: member.id },
    });

    return {
      message: 'You have successfully left the club',
    };
  }

  /**
   * Get all members of a club
   */
  async getClubMembers(clubId: string, hostId: string, userRole?: Role) {
    await this.clubAccess.ensureManagedClub(clubId, hostId, userRole);

    const members = await this.prisma.clubMember.findMany({
      where: { clubId },
      include: {
        user: {
          select: {
            id: true,
            name: true,
            email: true,
            gender: true,
            image: true,
            phone: true,
            level: true,
          },
        },
      },
      orderBy: { createdAt: 'asc' },
    });
    const activity = await this.memberBadges.getActivity(clubId, members);
    return members.map((m) => ({
      ...m,
      ...toClubMemberActivityDto(activity.get(m.userId)),
    }));
  }

  /**
   * Add a user to a club
   */
  async addMemberToClub(
    clubId: string,
    userId: string,
    hostId: string,
    userRole?: Role
  ) {
    await this.clubAccess.ensureManagedClub(clubId, hostId, userRole);

    // Check if user exists
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }

    // Check if already a member
    const existingMember = await this.prisma.clubMember.findUnique({
      where: {
        clubId_userId: { clubId, userId },
      },
    });

    if (existingMember) {
      throw new ConflictException('User is already a member of this club');
    }

    const club = await this.prisma.club.findUniqueOrThrow({
      where: { id: clubId },
      select: {
        id: true,
        name: true,
        maxMembers: true,
        _count: {
          select: { members: { where: { status: MemberStatus.ACTIVE } } },
        },
      },
    });
    if (club.maxMembers && club._count.members >= club.maxMembers) {
      throw new BadRequestException('This club has reached maximum capacity');
    }

    const member = await this.prisma.clubMember.create({
      data: {
        clubId,
        userId,
      },
      include: {
        user: {
          select: {
            id: true,
            name: true,
            email: true,
            gender: true,
            image: true,
          },
        },
      },
    });
    void this.changeNotifier.memberAdded(club, userId, hostId);
    return member;
  }

  /**
   * Remove a user from a club
   */
  async removeMemberFromClub(
    clubId: string,
    userId: string,
    hostId: string,
    userRole?: Role
  ) {
    const member = await this.clubAccess.ensureCanManageMember(
      clubId,
      hostId,
      userId,
      userRole
    );

    const club = await this.prisma.club.findUnique({
      where: { id: clubId },
      select: { name: true },
    });
    const clubName = club?.name || 'CLB';

    await this.prisma.clubMember.delete({
      where: { id: member.id },
    });

    void this.notificationsService.createForUser(
      userId,
      NotificationType.CLUB,
      'Thông báo rời CLB',
      `Bạn đã rời khỏi CLB "${clubName}".`,
      {
        action: 'club_member_removed',
        clubId,
        clubName,
      }
    );

    return { success: true };
  }

  /**
   * Update a member's role in a club
   */
  async updateMemberRole(
    clubId: string,
    userId: string,
    hostId: string,
    role: MemberRole,
    userRole?: Role
  ) {
    const member = await this.clubAccess.ensureCanManageMember(
      clubId,
      hostId,
      userId,
      userRole
    );

    const updated = await this.prisma.clubMember.update({
      where: { id: member.id },
      data: { role },
      include: { club: { select: { name: true } } },
    });

    const clubName = updated.club?.name || 'CLB';
    const roleName =
      role === MemberRole.ADMIN
        ? 'Quản trị viên'
        : role === MemberRole.MODERATOR
          ? 'Kiểm duyệt viên'
          : 'Thành viên';

    void this.notificationsService.createForUser(
      userId,
      NotificationType.CLUB,
      'Cập nhật vai trò trong CLB',
      `Bạn đã được bổ nhiệm làm ${roleName} của CLB "${clubName}".`,
      {
        action: 'club_member_role_updated',
        clubId,
        clubName,
        role,
        roleName,
      },
      {
        dedupeKey: `club:${clubId}:member:${userId}:role:${role}`,
        conflictMode: 'COALESCE',
      }
    );

    return updated;
  }

  /**
   * Search users for a club
   */
  async searchUsersForClub(
    hostId: string,
    query: string,
    userRole?: Role,
    clubId?: string
  ) {
    const trimmedQuery = query.trim();
    if (!trimmedQuery) {
      return [];
    }

    if (clubId) {
      await this.clubAccess.ensureManagedClub(clubId, hostId, userRole);
    } else if (userRole !== Role.ADMIN) {
      const canManageAnyClub = await this.prisma.club.count({
        where: {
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
        },
      });

      if (canManageAnyClub === 0) {
        throw new ForbiddenException('Not authorized to search club users');
      }
    }

    const searchWhere: Prisma.UserWhereInput = {
      OR: [
        { name: { contains: trimmedQuery, mode: 'insensitive' } },
        { email: { contains: trimmedQuery, mode: 'insensitive' } },
        { phone: { contains: trimmedQuery, mode: 'insensitive' } },
      ],
    };

    const membershipFilter: Prisma.ClubMemberWhereInput | undefined = clubId
      ? { clubId }
      : userRole === Role.ADMIN
        ? undefined
        : {
            club: {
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
            },
          };

    const users = await this.prisma.user.findMany({
      where: {
        AND: [
          searchWhere,
          ...(clubId || userRole === Role.ADMIN
            ? []
            : [
                {
                  playerRecords: {
                    some: {
                      session: {
                        hostId,
                      },
                    },
                  },
                },
              ]),
        ],
      },
      select: {
        id: true,
        name: true,
        email: true,
        gender: true,
        image: true,
        phone: true,
        clubMemberships: {
          ...(membershipFilter ? { where: membershipFilter } : {}),
          include: {
            club: {
              select: {
                id: true,
                name: true,
                color: true,
              },
            },
          },
        },
      },
      take: 20,
    });

    return users.map((user) => ({
      ...user,
      clubs: user.clubMemberships.map((m) => m.club),
      clubMemberships: undefined,
    }));
  }
}
