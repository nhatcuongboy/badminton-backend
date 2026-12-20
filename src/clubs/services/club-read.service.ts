import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import {
  MemberRole,
  MemberStatus,
  ClubStatus,
  PlayerProfileStatus,
  Role,
} from '@prisma/client';
import { ClubAccessService } from './club-access.service';
import { ClubMemberBadgesService } from './club-member-badges.service';
import { toClubMemberActivityDto } from '../utils/club-member-activity.dto';

/** Club detail pages and admin club lists. */
@Injectable()
export class ClubReadService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly clubAccess: ClubAccessService,
    private readonly memberBadges: ClubMemberBadgesService
  ) {}

  /**
   * Get club details by ID or slug
   */
  async getClubDetails(idOrSlug: string, inviteCode?: string) {
    const club = await this.prisma.club.findFirst({
      where: {
        OR: [{ id: idOrSlug }, { slug: idOrSlug }],
      },
      include: {
        invite: { select: { code: true } },
        host: {
          select: {
            id: true,
            name: true,
            email: true,
            image: true,
          },
        },
        schedules: {
          orderBy: { dayOfWeek: 'asc' },
          where: { isActive: true }, // only show active schedules publicly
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
        members: {
          where: { status: MemberStatus.ACTIVE },
          include: {
            user: {
              select: {
                id: true,
                name: true,
                image: true,
                gender: true,
                level: true,
              },
            },
          },
          orderBy: [{ role: 'asc' }, { createdAt: 'asc' }],
        },
        playerProfiles: {
          where: {
            status: PlayerProfileStatus.ACTIVE,
            linkedUserId: null,
          },
          select: {
            id: true,
            name: true,
            gender: true,
            level: true,
            createdAt: true,
          },
          orderBy: { createdAt: 'asc' },
        },
        announcements: {
          // Postgres sorts NULLs first on DESC, which put every unpinned
          // announcement above the pinned ones.
          orderBy: [
            { pinnedUntil: { sort: 'desc', nulls: 'last' } },
            { createdAt: 'desc' },
          ],
          take: 5,
          include: {
            author: {
              select: {
                id: true,
                name: true,
                image: true,
              },
            },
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
    });

    if (!club) {
      throw new NotFoundException('Club not found');
    }

    // Block access to pending clubs
    if (club.status === ClubStatus.PENDING) {
      throw new NotFoundException('Club not found');
    }

    // Reported only when the caller came through an invite link, so the
    // client can tell a stale link from a normal visit. The code itself is
    // never echoed back.
    const inviteValid = inviteCode
      ? this.clubAccess.matchesInvite(club.invite?.code, inviteCode)
      : undefined;

    // Only show full details if club is public — or the viewer holds a valid
    // invite, which is exactly how a private club is meant to be shared.
    if (!club.isPublic && !inviteValid) {
      return {
        id: club.id,
        name: club.name,
        description: club.description,
        color: club.color,
        image: club.image,
        isPublic: club.isPublic,
        joinPolicy: club.joinPolicy,
        message: 'This is a private club',
        inviteValid,
      };
    }

    // A typed leader name only stands in while the owner has no membership,
    // i.e. an admin set the club up for someone not on Vmito. Next to a real
    // owner it used to replace their name, so the page showed a leader nobody
    // could find; then the owner's own name and avatar win. In the stand-in
    // case the owner is the admin's account, whose avatar is not the leader's.
    const ownerIsMember = club.members.some((m) => m.userId === club.hostId);
    const provisionalHostName = ownerIsMember
      ? null
      : club.hostName?.trim() || null;

    // Fetch venues referenced by schedule notes to get district/city. Club
    // forms write each note as "<venue name> | <address>", so only the part
    // before the separator is a venue name.
    const scheduleVenueNames = [
      ...new Set(
        club.schedules
          .map((s) => s.notes?.split(' | ')[0]?.trim())
          .filter(Boolean) as string[]
      ),
    ];
    const scheduleVenues =
      scheduleVenueNames.length > 0
        ? await this.prisma.venue.findMany({
            where: { name: { in: scheduleVenueNames } },
            select: {
              id: true,
              name: true,
              address: true,
              district: true,
              city: true,
              newAddress: true,
              newDistrict: true,
              newCity: true,
              lat: true,
              lng: true,
            },
          })
        : [];

    return {
      id: club.id,
      slug: club.slug ?? undefined,
      name: club.name,
      description: club.description,
      color: club.color,
      image: club.image,
      images: club.images,
      logo: club.logo,
      logoPublicId: club.logoPublicId,
      socialLinks: club.socialLinks,
      location: club.location,
      requiredLevels: club.requiredLevels,
      isPublic: club.isPublic,
      joinPolicy: club.joinPolicy,
      maxMembers: club.maxMembers,
      memberCount: club._count.members + club.playerProfiles.length,
      sessionCount: club.sessionCount,
      averageRating: club.averageRating,
      reviewCount: club.reviewCount,
      totalPlayersServed: club.totalPlayersServed,
      hostName: provisionalHostName ?? undefined,
      hostIsMember: ownerIsMember,
      host: provisionalHostName
        ? { ...club.host, name: provisionalHostName, image: null }
        : club.host,
      schedules: club.schedules,
      defaultVenue: club.defaultVenue,
      members: club.members.map((m) => ({
        id: m.id,
        role: m.role,
        createdAt: m.createdAt,
        user: m.user,
      })),
      guestProfiles: club.playerProfiles,
      announcements: club.announcements,
      createdAt: club.createdAt,
      scheduleVenues,
      inviteValid,
    };
  }

  /**
   * Get club members with server-side pagination (public).
   * Returns members sorted by role (owner first, then admin, moderator, member, guest)
   * then by name.
   */
  async getClubMembersPaginated(
    clubId: string,
    page: number,
    limit: number,
    _userId?: string
  ) {
    const where = { clubId, status: MemberStatus.ACTIVE };

    const [total, members] = await this.prisma.$transaction([
      this.prisma.clubMember.count({ where }),
      this.prisma.clubMember.findMany({
        where,
        skip: (page - 1) * limit,
        take: limit,
        include: {
          user: {
            select: {
              id: true,
              name: true,
              image: true,
              gender: true,
              level: true,
            },
          },
        },
        orderBy: [{ role: 'asc' }, { createdAt: 'asc' }],
      }),
    ]);

    // Also fetch guest profiles (standalone, not linked to a user)
    const guestProfiles = await this.prisma.hostPlayerProfile.findMany({
      where: {
        clubId,
        status: PlayerProfileStatus.ACTIVE,
        linkedUserId: null,
      },
      select: {
        id: true,
        name: true,
        gender: true,
        level: true,
        createdAt: true,
      },
      orderBy: { createdAt: 'asc' },
    });

    const activity = await this.memberBadges.getActivity(clubId, members);

    return {
      items: members.map((m) => ({
        id: m.id,
        role: m.role,
        userId: m.userId,
        name: m.user.name,
        image: m.user.image,
        gender: m.user.gender,
        level: m.user.level,
        createdAt: m.createdAt,
        ...toClubMemberActivityDto(activity.get(m.userId)),
      })),
      guests: guestProfiles.map((g) => ({
        id: g.id,
        name: g.name,
        gender: g.gender,
        level: g.level,
        createdAt: g.createdAt,
      })),
      total: total + guestProfiles.length,
      page,
      limit,
      totalPages: Math.ceil((total + guestProfiles.length) / limit),
    };
  }

  /**
   * Get clubs for management. Admins can manage all clubs in the system.
   */
  async getClubs(hostId: string, userRole?: Role) {
    const clubs = await this.prisma.club.findMany({
      where: userRole === Role.ADMIN ? {} : { hostId },
      include: {
        _count: {
          select: { members: true },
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
        feeConfigs: {
          where: {
            month: new Date().getMonth() + 1,
            year: new Date().getFullYear(),
          },
          take: 1,
        },
      },
      orderBy: { createdAt: 'asc' },
    });

    const guestProfileCounts =
      await this.clubAccess.getActiveGuestProfileCounts(
        clubs.map((club) => club.id)
      );

    return clubs.map((club) => ({
      ...club,
      memberCount: club._count.members + (guestProfileCounts.get(club.id) ?? 0),
      currentMonthFee: club.feeConfigs[0] || null,
      _count: undefined,
      feeConfigs: undefined,
    }));
  }

  /**
   * Get a single club by ID for management
   */
  async getClub(clubId: string, userId: string, userRole?: Role) {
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
                      userId: userId,
                      role: MemberRole.ADMIN,
                      status: MemberStatus.ACTIVE,
                    },
                  },
                },
              ],
            }),
      },
      include: {
        _count: {
          select: { members: true },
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
        feeConfigs: {
          orderBy: [{ year: 'desc' }, { month: 'desc' }],
        },
        host: { select: { id: true, name: true, image: true } },
      },
    });

    if (!club) {
      throw new NotFoundException('Club not found');
    }

    const guestProfileCounts =
      await this.clubAccess.getActiveGuestProfileCounts([club.id]);

    // Same leader rule as the public detail: the club form shows the owner
    // account when it is a member, and the typed name only otherwise.
    const ownerMembership = await this.prisma.clubMember.findUnique({
      where: { clubId_userId: { clubId: club.id, userId: club.hostId } },
      select: { status: true },
    });
    const hostIsMember = ownerMembership?.status === MemberStatus.ACTIVE;
    const hostName = hostIsMember ? null : club.hostName?.trim() || null;

    return {
      ...club,
      hostName,
      hostIsMember,
      host: hostName
        ? { ...club.host, name: hostName, image: null }
        : club.host,
      memberCount: club._count.members + (guestProfileCounts.get(club.id) ?? 0),
      _count: undefined,
    };
  }
}
