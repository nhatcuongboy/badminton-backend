import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { MemberRole, MemberStatus, ClubStatus } from '@prisma/client';
import { ClubAccessService } from './club-access.service';
import { ClubMemberBadgesService } from './club-member-badges.service';

/** A user's own clubs and join requests. */
@Injectable()
export class ClubUserService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly clubAccess: ClubAccessService,
    private readonly memberBadges: ClubMemberBadgesService
  ) {}

  /**
   * Get clubs for a user. [withBadges] adds `memberBadges` (the user's own
   * activity badges in each club they are a member of) for the profile's
   * Nhóm tab; other callers skip the extra per-club queries.
   */
  async getUserClubs(userId: string, { withBadges = false } = {}) {
    // Get clubs where user is a member
    const memberships = await this.prisma.clubMember.findMany({
      where: {
        userId,
        status: MemberStatus.ACTIVE,
      },
      include: {
        club: {
          include: {
            host: {
              select: {
                id: true,
                name: true,
                image: true,
              },
            },
            schedules: {
              orderBy: { dayOfWeek: 'asc' },
              where: { isActive: true }, // only show active schedules in member/public views
            },
            defaultVenue: {
              select: {
                id: true,
                name: true,
                address: true,
                district: true,
                city: true,
                newAddress: true,
                newDistrict: true,
                newCity: true,
              },
            },
            _count: {
              select: {
                members: {
                  where: { status: MemberStatus.ACTIVE },
                },
              },
            },
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });

    // Get pending clubs where user is the host
    const pendingClubs = await this.prisma.club.findMany({
      where: {
        hostId: userId,
        status: ClubStatus.PENDING,
      },
      include: {
        host: {
          select: {
            id: true,
            name: true,
            image: true,
          },
        },
        schedules: {
          orderBy: { dayOfWeek: 'asc' },
        },
        defaultVenue: {
          select: {
            id: true,
            name: true,
            address: true,
            district: true,
            city: true,
            newAddress: true,
            newDistrict: true,
            newCity: true,
          },
        },
        _count: {
          select: {
            members: {
              where: { status: MemberStatus.ACTIVE },
            },
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });

    // Get approved clubs where user is the host
    const hostedClubs = await this.prisma.club.findMany({
      where: {
        hostId: userId,
        status: ClubStatus.APPROVED,
      },
      include: {
        host: {
          select: {
            id: true,
            name: true,
            image: true,
          },
        },
        schedules: {
          orderBy: { dayOfWeek: 'asc' },
        },
        defaultVenue: {
          select: {
            id: true,
            name: true,
            address: true,
            district: true,
            city: true,
            newAddress: true,
            newDistrict: true,
            newCity: true,
          },
        },
        _count: {
          select: {
            members: {
              where: { status: MemberStatus.ACTIVE },
            },
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });

    const guestProfileCounts =
      await this.clubAccess.getActiveGuestProfileCounts([
        ...memberships.map((membership) => membership.club.id),
        ...pendingClubs.map((club) => club.id),
        ...hostedClubs.map((club) => club.id),
      ]);

    // Map memberships to club data
    const memberClubs = memberships.map((m) => ({
      id: m.club.id,
      slug: m.club.slug ?? undefined,
      name: m.club.name,
      description: m.club.description,
      color: m.club.color,
      image: m.club.image,
      status: m.club.status,
      role: m.role,
      memberCount:
        m.club._count.members + (guestProfileCounts.get(m.club.id) ?? 0),
      host: m.club.host,
      schedules: m.club.schedules,
      defaultVenue: m.club.defaultVenue,
      joinedAt: m.createdAt,
    }));

    // Map pending clubs to club data
    const pendingClubsData = pendingClubs.map((club) => ({
      id: club.id,
      slug: club.slug ?? undefined,
      name: club.name,
      description: club.description,
      color: club.color,
      image: club.image,
      status: club.status,
      role: MemberRole.ADMIN, // User is the host/creator
      memberCount: club._count.members + (guestProfileCounts.get(club.id) ?? 0),
      host: club.host,
      schedules: club.schedules,
      defaultVenue: club.defaultVenue,
      joinedAt: club.createdAt,
    }));

    // Map hosted clubs to club data
    const hostedClubsData = hostedClubs.map((club) => ({
      id: club.id,
      slug: club.slug ?? undefined,
      name: club.name,
      description: club.description,
      color: club.color,
      image: club.image,
      status: club.status,
      role: MemberRole.ADMIN, // User is the host/creator
      memberCount: club._count.members + (guestProfileCounts.get(club.id) ?? 0),
      host: club.host,
      schedules: club.schedules,
      defaultVenue: club.defaultVenue,
      joinedAt: club.createdAt,
    }));

    // Merge all lists, deduplicating clubs where the user is both host and
    // member of the same club (host entry wins so role stays ADMIN)
    const mergedClubs = new Map<string, (typeof memberClubs)[number]>();
    for (const club of [
      ...memberClubs,
      ...hostedClubsData,
      ...pendingClubsData,
    ]) {
      mergedClubs.set(club.id, club);
    }
    const clubs = Array.from(mergedClubs.values());
    if (!withBadges) return clubs;

    const badges = await this.memberBadges.getBadgesForUser(
      userId,
      memberships.map((m) => ({ clubId: m.club.id, createdAt: m.createdAt }))
    );
    return clubs.map((club) => ({
      ...club,
      memberBadges: badges.get(club.id) ?? [],
    }));
  }

  /**
   * Get pending join requests for a user
   */
  async getUserJoinRequests(userId: string) {
    const requests = await this.prisma.clubJoinRequest.findMany({
      where: { userId },
      include: {
        club: {
          select: {
            id: true,
            name: true,
            image: true,
            host: {
              select: {
                id: true,
                name: true,
              },
            },
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });

    return requests.map((r) => ({
      id: r.id,
      // Frontend matches requests by clubId (e.g. join-status lookup, cancel
      // action) — must be top-level, not just nested inside `club`.
      clubId: r.clubId,
      status: r.status,
      message: r.message,
      response: r.response,
      club: r.club,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
    }));
  }

  // ===========================================
  // Club Management (for Hosts/Admins)
  // ===========================================

  async getUserClubsForHost(userId: string, hostId: string) {
    const memberships = await this.prisma.clubMember.findMany({
      where: {
        userId,
        club: { hostId },
      },
      include: {
        club: {
          include: {
            feeConfigs: {
              where: {
                month: new Date().getMonth() + 1,
                year: new Date().getFullYear(),
              },
              take: 1,
            },
          },
        },
      },
    });

    return memberships.map((m) => ({
      ...m.club,
      currentMonthFee: m.club.feeConfigs[0] || null,
      feeConfigs: undefined,
    }));
  }

  async isUserInClub(userId: string, clubId: string): Promise<boolean> {
    const member = await this.prisma.clubMember.findUnique({
      where: {
        clubId_userId: { clubId, userId },
      },
    });

    return !!member;
  }
}
