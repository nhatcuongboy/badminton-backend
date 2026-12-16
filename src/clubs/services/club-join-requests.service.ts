import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
  Logger,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import {
  MemberRole,
  MemberStatus,
  JoinRequestStatus,
  ClubJoinPolicy,
  ClubOperationalStatus,
  Role,
} from '@prisma/client';
import { NotificationsService } from '../../notifications/notifications.service';
import { ActivityFeedService } from '../../activities/activity-feed.service';
import { ClubAccessService } from './club-access.service';

/** Join requests: asking to join, and managers approving or rejecting. */
@Injectable()
export class ClubJoinRequestsService {
  private readonly logger = new Logger(ClubJoinRequestsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly notificationsService: NotificationsService,
    private readonly activityFeedService: ActivityFeedService,
    private readonly clubAccess: ClubAccessService
  ) {}

  /**
   * Request to join a club
   */
  async requestToJoinClub(
    clubId: string,
    userId: string,
    message?: string,
    inviteCode?: string
  ) {
    const club = await this.prisma.club.findUnique({
      where: { id: clubId },
      include: {
        invite: { select: { code: true } },
        members: {
          where: { userId },
        },
        joinRequests: {
          where: { userId, status: JoinRequestStatus.PENDING },
        },
        _count: {
          select: { members: { where: { status: MemberStatus.ACTIVE } } },
        },
      },
    });

    if (!club) {
      throw new NotFoundException('Club not found');
    }

    // Block joining if club is not operationally active
    if (club.operationalStatus !== ClubOperationalStatus.ACTIVE) {
      throw new BadRequestException(
        'This club is not currently accepting new members'
      );
    }

    // Check if already a member
    if (club.members.length > 0) {
      throw new ConflictException('You are already a member of this club');
    }

    // An invite link is a manager's standing approval: it joins directly,
    // whatever the join policy, and settles any request still pending.
    if (inviteCode !== undefined) {
      if (!this.clubAccess.matchesInvite(club.invite?.code, inviteCode)) {
        throw new BadRequestException(
          'This invite link is invalid or has been reset'
        );
      }
      if (club.maxMembers && club._count.members >= club.maxMembers) {
        throw new BadRequestException('This club has reached maximum capacity');
      }
      const [, settled] = await this.prisma.$transaction([
        this.prisma.clubMember.create({
          data: { clubId, userId, status: MemberStatus.ACTIVE },
        }),
        this.prisma.clubJoinRequest.updateMany({
          where: { clubId, userId, status: JoinRequestStatus.PENDING },
          data: { status: JoinRequestStatus.APPROVED },
        }),
        this.prisma.clubInvite.update({
          where: { clubId },
          data: { useCount: { increment: 1 } },
        }),
      ]);
      if (settled.count > 0) this.syncReviewerBadges(clubId);
      await this.activityFeedService.postClubMemberJoined(club, userId);
      return {
        status: 'joined',
        message: `You have successfully joined ${club.name}`,
      };
    }

    // Check if already has pending request
    if (club.joinRequests.length > 0) {
      throw new ConflictException('You already have a pending join request');
    }

    // Check max members
    if (club.maxMembers && club._count.members >= club.maxMembers) {
      throw new BadRequestException('This club has reached maximum capacity');
    }

    // Check join policy
    if (club.joinPolicy === ClubJoinPolicy.INVITATION_ONLY) {
      throw new BadRequestException('This club is invitation only');
    }

    // If OPEN, add directly as member
    if (club.joinPolicy === ClubJoinPolicy.OPEN) {
      const member = await this.prisma.clubMember.create({
        data: {
          clubId,
          userId,
          status: MemberStatus.ACTIVE,
        },
        include: {
          club: {
            select: { name: true },
          },
        },
      });

      await this.activityFeedService.postClubMemberJoined(club, userId);

      return {
        status: 'joined',
        message: `You have successfully joined ${member.club.name}`,
      };
    }

    // APPROVAL_REQUIRED - create or update join request
    const joinRequest = await this.prisma.clubJoinRequest.upsert({
      where: {
        clubId_userId: { clubId, userId },
      },
      create: {
        clubId,
        userId,
        message,
        status: JoinRequestStatus.PENDING,
      },
      update: {
        message,
        status: JoinRequestStatus.PENDING,
        response: null,
      },
      include: {
        club: {
          select: { name: true },
        },
      },
    });

    this.syncReviewerBadges(clubId);

    void this.prisma.user
      .findUnique({ where: { id: userId }, select: { name: true } })
      .then(async (user) => {
        const club = await this.prisma.club.findUnique({
          where: { id: clubId },
          select: {
            name: true,
            hostId: true,
            members: {
              where: {
                status: MemberStatus.ACTIVE,
                role: { in: [MemberRole.ADMIN, MemberRole.MODERATOR] },
              },
              select: { userId: true },
            },
          },
        });
        if (!club) return;
        const requesterName = user?.name || 'Someone';
        const reviewers = [
          club.hostId,
          ...club.members.map((m) => m.userId),
        ].filter((id) => id !== userId);

        await this.notificationsService.sendPushNotification(reviewers, {
          id: `club-join-${clubId}-${joinRequest.id}-${Date.now()}`,
          type: 'CLUB',
          title: 'Yêu cầu gia nhập CLB mới',
          message: `${requesterName} muốn tham gia CLB "${club.name}".`,
          data: {
            action: 'club_join_request',
            clubId,
            clubName: club.name,
            playerName: requesterName,
            requestId: joinRequest.id,
          },
        });
      })
      .catch((error: unknown) => {
        this.logger.warn(
          `Failed to send club join request push: ${error instanceof Error ? error.message : String(error)}`
        );
      });

    return {
      status: 'pending',
      message: `Your request to join ${joinRequest.club.name} has been submitted`,
      requestId: joinRequest.id,
    };
  }

  /**
   * Cancel / withdraw a pending join request
   */
  async cancelJoinRequest(clubId: string, userId: string) {
    const request = await this.prisma.clubJoinRequest.findFirst({
      where: {
        clubId,
        userId,
        status: JoinRequestStatus.PENDING,
      },
    });

    if (!request) {
      throw new NotFoundException('Pending join request not found');
    }

    await this.prisma.clubJoinRequest.delete({
      where: { id: request.id },
    });

    this.syncReviewerBadges(clubId);
    return { message: 'Join request cancelled successfully' };
  }

  /**
   * Get all join requests for a club
   */
  async getAllPendingJoinRequests() {
    return this.prisma.clubJoinRequest.findMany({
      where: { status: JoinRequestStatus.PENDING },
      include: {
        club: {
          select: { id: true, slug: true, name: true, image: true },
        },
        user: {
          select: {
            id: true,
            name: true,
            email: true,
            image: true,
            gender: true,
            level: true,
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  async getManagedJoinRequests(userId: string) {
    return this.prisma.clubJoinRequest.findMany({
      where: {
        status: JoinRequestStatus.PENDING,
        club: {
          OR: [
            { hostId: userId },
            {
              members: {
                some: {
                  userId,
                  status: MemberStatus.ACTIVE,
                  role: { in: [MemberRole.ADMIN, MemberRole.MODERATOR] },
                },
              },
            },
          ],
        },
      },
      include: {
        club: {
          select: { id: true, slug: true, name: true, image: true },
        },
        user: {
          select: {
            id: true,
            name: true,
            email: true,
            image: true,
            gender: true,
            level: true,
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  async getJoinRequests(clubId: string, hostId: string, userRole?: Role) {
    // Host, club ADMIN/MODERATOR or system admin — the same set
    // `/clubs/my/join-requests` lists requests to, so everyone who sees a
    // request can act on it.
    await this.clubAccess.ensureCanReviewJoinRequests(clubId, hostId, userRole);

    return this.prisma.clubJoinRequest.findMany({
      where: { clubId },
      include: {
        user: {
          select: {
            id: true,
            name: true,
            email: true,
            image: true,
            gender: true,
            level: true,
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  async getJoinRequestById(
    clubId: string,
    requestId: string,
    hostId: string,
    userRole?: Role
  ) {
    // Host, club ADMIN/MODERATOR or system admin — the same set
    // `/clubs/my/join-requests` lists requests to, so everyone who sees a
    // request can act on it.
    await this.clubAccess.ensureCanReviewJoinRequests(clubId, hostId, userRole);

    const request = await this.prisma.clubJoinRequest.findUnique({
      where: { id: requestId },
      include: {
        club: {
          select: { id: true, slug: true, name: true, image: true },
        },
        user: {
          select: {
            id: true,
            name: true,
            email: true,
            image: true,
            gender: true,
            level: true,
            phone: true,
            emailVerified: true,
            createdAt: true,
          },
        },
      },
    });

    if (!request || request.clubId !== clubId) {
      throw new NotFoundException('Join request not found');
    }

    // Count past sessions the requester has actually played, to help the
    // host judge the request (shown only if > 0 on the client)
    const sessionsPlayedCount = await this.prisma.player.count({
      where: {
        userId: request.userId,
        registrationStatus: 'APPROVED',
        session: { status: 'FINISHED' },
      },
    });

    return { ...request, sessionsPlayedCount };
  }

  /**
   * Approve a join request
   */
  async approveJoinRequest(
    clubId: string,
    requestId: string,
    hostId: string,
    userRole?: Role
  ) {
    await this.clubAccess.ensureCanReviewJoinRequests(clubId, hostId, userRole);
    const club = await this.prisma.club.findUniqueOrThrow({
      where: { id: clubId },
      include: {
        _count: {
          select: { members: { where: { status: MemberStatus.ACTIVE } } },
        },
      },
    });

    // Same gates as a self-join: approving must not bypass them.
    if (club.operationalStatus !== ClubOperationalStatus.ACTIVE) {
      throw new BadRequestException(
        'This club is not currently accepting new members'
      );
    }
    if (club.maxMembers && club._count.members >= club.maxMembers) {
      throw new BadRequestException('This club has reached maximum capacity');
    }

    const request = await this.prisma.clubJoinRequest.findUnique({
      where: { id: requestId },
      include: { club: { select: { name: true } } },
    });

    if (!request || request.clubId !== clubId) {
      throw new NotFoundException('Join request not found');
    }

    if (request.status !== JoinRequestStatus.PENDING) {
      throw new BadRequestException('Request is already processed');
    }

    // Start transaction to approve request and add member
    const result = await this.prisma.$transaction(async (tx) => {
      // 1. Update request status
      await tx.clubJoinRequest.update({
        where: { id: requestId },
        data: { status: JoinRequestStatus.APPROVED },
      });

      // 2. Check if already a member
      const existingMember = await tx.clubMember.findUnique({
        where: {
          clubId_userId: { clubId, userId: request.userId },
        },
      });

      if (existingMember) {
        return { status: 'already_member' };
      }

      // 3. Create member record
      return tx.clubMember.create({
        data: {
          clubId,
          userId: request.userId,
          role: MemberRole.MEMBER,
        },
      });
    });

    this.syncReviewerBadges(clubId);
    if (!('status' in result)) {
      await this.activityFeedService.postClubMemberJoined(club, request.userId);
    }

    void this.notificationsService
      .createForUser(
        request.userId,
        'CLUB',
        'Yêu cầu gia nhập CLB được duyệt',
        `Chúc mừng bạn đã trở thành thành viên của CLB "${club.name}".`,
        {
          action: 'club_join_approved',
          clubId,
          clubName: club.name,
        },
        { dedupeKey: `club:${clubId}:user:${request.userId}:approved` }
      )
      .catch((error: unknown) => {
        this.logger.warn(
          `Failed to send club join approved push: ${error instanceof Error ? error.message : String(error)}`
        );
      });

    return result;
  }

  /**
   * Reject a join request
   */
  async rejectJoinRequest(
    clubId: string,
    requestId: string,
    hostId: string,
    response?: string,
    userRole?: Role
  ) {
    await this.clubAccess.ensureCanReviewJoinRequests(clubId, hostId, userRole);

    const request = await this.prisma.clubJoinRequest.findUnique({
      where: { id: requestId },
      include: { club: { select: { name: true } } },
    });

    if (!request || request.clubId !== clubId) {
      throw new NotFoundException('Join request not found');
    }

    if (request.status !== JoinRequestStatus.PENDING) {
      throw new BadRequestException('Request is already processed');
    }

    const rejected = await this.prisma.clubJoinRequest.update({
      where: { id: requestId },
      data: {
        status: JoinRequestStatus.REJECTED,
        response,
      },
    });
    this.syncReviewerBadges(clubId);

    const clubName = request.club?.name || 'Club';
    void this.notificationsService
      .createForUser(
        request.userId,
        'CLUB',
        'Yêu cầu gia nhập CLB bị từ chối',
        `Yêu cầu gia nhập CLB "${clubName}" của bạn không được chấp thuận.`,
        {
          action: 'club_join_rejected',
          clubId,
          clubName,
          ...(response ? { rejectionReason: response } : {}),
        },
        { dedupeKey: `club:${clubId}:user:${request.userId}:rejected` }
      )
      .catch((error: unknown) => {
        this.logger.warn(
          `Failed to send club join rejected push: ${error instanceof Error ? error.message : String(error)}`
        );
      });

    return rejected;
  }

  /**
   * Refreshes the icon badge of everyone who reviews this club's join
   * requests (host + ADMIN/MODERATOR members); their pending count changed.
   * Fire-and-forget: a badge must never fail the club action.
   */
  private syncReviewerBadges(clubId: string) {
    void this.prisma.club
      .findUnique({
        where: { id: clubId },
        select: {
          hostId: true,
          members: {
            where: {
              status: MemberStatus.ACTIVE,
              role: { in: [MemberRole.ADMIN, MemberRole.MODERATOR] },
            },
            select: { userId: true },
          },
        },
      })
      .then((club) => {
        if (!club) return;
        this.notificationsService.syncBadges([
          club.hostId,
          ...club.members.map((member) => member.userId),
        ]);
      })
      .catch((error: unknown) => {
        this.logger.warn(
          `Club badge sync failed: ${error instanceof Error ? error.message : String(error)}`
        );
      });
  }
}
