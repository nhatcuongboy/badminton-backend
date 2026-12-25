import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { CreateClubDto, UpdateClubDto } from './dto';
import {
  Prisma,
  MemberRole,
  MemberStatus,
  ClubStatus,
  Role,
} from '@prisma/client';
import {
  removeVietnameseTones,
  generateSlug,
} from '../common/utils/string.utils';
import { randomBytes } from 'crypto';
import { NotificationsService } from '../notifications/notifications.service';
import { VALID_LEVELS } from '../common/constants/level.constants';
import { ActivityFeedService } from '../activities/activity-feed.service';
import { ClubAccessService } from './services/club-access.service';
import { ClubDiscoveryService } from './services/club-discovery.service';
import { ClubReadService } from './services/club-read.service';
import { ClubUserService } from './services/club-user.service';
import { ClubJoinRequestsService } from './services/club-join-requests.service';
import { ClubMembersService } from './services/club-members.service';
import { ClubFeesService } from './services/club-fees.service';
import { ClubAnnouncementsService } from './services/club-announcements.service';
import { ClubModerationService } from './services/club-moderation.service';
import { ClubMemberBadgesService } from './services/club-member-badges.service';
import { ClubChangeNotifierService } from './services/club-change-notifier.service';
import { ClubBadgeAwardsService } from './services/club-badge-awards.service';

/**
 * Facade for club use cases. Club CRUD and invite links live here.
 * Everything else is delegated to focused services under `./services/`, so
 * callers keep one entry point and an unchanged API.
 */
@Injectable()
export class ClubsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly notificationsService: NotificationsService,
    private readonly activityFeedService: ActivityFeedService,
    private readonly clubAccess: ClubAccessService,
    private readonly discovery: ClubDiscoveryService,
    private readonly reads: ClubReadService,
    private readonly userClubs: ClubUserService,
    private readonly joinRequests: ClubJoinRequestsService,
    private readonly members: ClubMembersService,
    private readonly fees: ClubFeesService,
    private readonly announcements: ClubAnnouncementsService,
    private readonly moderation: ClubModerationService,
    private readonly memberBadges: ClubMemberBadgesService,
    private readonly badgeAwards: ClubBadgeAwardsService,
    private readonly changeNotifier: ClubChangeNotifierService
  ) {}

  private stripHtmlTags(html: string | null | undefined): string {
    if (!html) return '';
    return html.replace(/<[^>]*>/g, '').trim();
  }

  private generateSearchTerms(
    name: string,
    hostName: string | null | undefined,
    description: string | null | undefined,
    location: string | null | undefined,
    venueInfo: string = ''
  ): string {
    const cleanDescription = this.stripHtmlTags(description);
    return removeVietnameseTones(
      `${name} ${hostName || ''} ${cleanDescription} ${location || ''} ${venueInfo}`
    ).toLowerCase();
  }

  private validateRequiredLevels(requiredLevels?: number[]) {
    if (requiredLevels === undefined) return;

    if (!Array.isArray(requiredLevels)) {
      throw new BadRequestException('requiredLevels must be an array');
    }

    const invalidLevels = requiredLevels.filter(
      (level) => !VALID_LEVELS.includes(level)
    );

    if (invalidLevels.length > 0) {
      throw new BadRequestException(
        `Invalid level values: ${invalidLevels.join(', ')}. Valid levels are: ${VALID_LEVELS.join(', ')}`
      );
    }
  }

  private async uniqueClubSlug(name: string): Promise<string> {
    const base = generateSlug(name);
    const suffix = Math.random().toString(36).substring(2, 7);
    const candidate = `${base}-${suffix}`;
    const existing = await this.prisma.club.findUnique({
      where: { slug: candidate },
    });
    if (existing) return this.uniqueClubSlug(name);
    return candidate;
  }

  /** No 0/O or 1/I, so a code read aloud or retyped survives. 32 symbols
   * keep `byte % length` unbiased; 8 of them give ~10^12 codes. */
  private static readonly INVITE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

  private generateInviteCode(): string {
    const alphabet = ClubsService.INVITE_ALPHABET;
    return Array.from(
      randomBytes(8),
      (b) => alphabet[b % alphabet.length]
    ).join('');
  }

  private readonly inviteSelect = {
    code: true,
    useCount: true,
    createdAt: true,
    updatedAt: true,
  } as const;

  /** The club's live invite, or null when links are off. */
  async getClubInvite(clubId: string, userId: string, userRole?: Role) {
    await this.clubAccess.ensureManagedClub(clubId, userId, userRole);
    return this.prisma.clubInvite.findUnique({
      where: { clubId },
      select: this.inviteSelect,
    });
  }

  async resetClubInvite(clubId: string, userId: string, userRole?: Role) {
    await this.clubAccess.ensureManagedClub(clubId, userId, userRole);
    // A collision on the unique code is astronomically rare; retry anyway
    // rather than surface a 500.
    for (let attempt = 0; ; attempt++) {
      const code = this.generateInviteCode();
      try {
        return await this.prisma.clubInvite.upsert({
          where: { clubId },
          create: { clubId, code },
          update: { code, useCount: 0 },
          select: this.inviteSelect,
        });
      } catch (error) {
        const isCollision =
          error instanceof Prisma.PrismaClientKnownRequestError &&
          error.code === 'P2002';
        if (!isCollision || attempt >= 2) throw error;
      }
    }
  }

  async disableClubInvite(clubId: string, userId: string, userRole?: Role) {
    await this.clubAccess.ensureManagedClub(clubId, userId, userRole);
    await this.prisma.clubInvite.deleteMany({ where: { clubId } });
    return { success: true };
  }

  /**
   * Create a new club
   */
  async createClub(creatorId: string, role: Role, dto: CreateClubDto) {
    const { schedules, socialLinks, hostUserId, hostName, ...clubData } = dto;
    const isAdmin = role === Role.ADMIN;

    // The leader ("Trưởng nhóm") is a Vmito account whenever there is one: an
    // admin-picked user becomes the owner, everyone else owns what they
    // create. `hostName` is kept only for an admin setting a club up for
    // someone not on Vmito yet; a typed name next to a real account is what
    // made the club page show a name nobody could find.
    const hostId = (isAdmin && hostUserId?.trim()) || creatorId;
    const provisionalHostName =
      isAdmin && hostId === creatorId ? hostName?.trim() || null : null;
    if (hostId !== creatorId) await this.ensureUserExists(hostId);

    // Check for duplicate name
    const existing = await this.prisma.club.findUnique({
      where: {
        hostId_name: { hostId, name: dto.name },
      },
    });

    if (existing) {
      throw new ConflictException('A club with this name already exists');
    }

    // Validate venue exists if provided
    if (dto.defaultVenueId) {
      const venue = await this.prisma.venue.findUnique({
        where: { id: dto.defaultVenueId },
      });
      if (!venue) {
        throw new NotFoundException('Venue not found');
      }
    }

    this.validateRequiredLevels(dto.requiredLevels);

    // All clubs are approved immediately upon creation
    const clubStatus = ClubStatus.APPROVED;

    // Fetch venue info for searchTerms if defaultVenueId provided
    let venueInfo = '';
    if (dto.defaultVenueId) {
      const venue = await this.prisma.venue.findUnique({
        where: { id: dto.defaultVenueId },
        select: { name: true, address: true, district: true, city: true },
      });
      if (venue) {
        venueInfo = `${venue.name} ${venue.address} ${venue.district || ''} ${venue.city || ''}`;
      }
    }

    const club = await this.prisma.$transaction(async (tx) => {
      const slug = await this.uniqueClubSlug(dto.name);
      const club = await tx.club.create({
        data: {
          ...clubData,
          hostId,
          hostName: provisionalHostName,
          slug,
          isPublic: dto.isPublic ?? true,
          status: clubStatus,
          ...(schedules?.length && {
            schedules: {
              create: schedules.map((s) => ({
                dayOfWeek: s.dayOfWeek,
                startTime: s.startTime,
                endTime: s.endTime,
                notes: s.notes,
                isActive: s.isActive ?? true,
              })),
            },
          }),
          ...(socialLinks !== undefined && {
            socialLinks: socialLinks as unknown as Prisma.InputJsonValue,
          }),
          searchTerms: this.generateSearchTerms(
            dto.name,
            provisionalHostName,
            dto.description,
            dto.location,
            venueInfo
          ),
        },
        include: {
          schedules: true,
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
              numberOfCourts: true,
            },
          },
        },
      });

      // The owner is the club's first ADMIN member, unless the club waits
      // for a provisional leader who has no account yet.
      if (!provisionalHostName) {
        await tx.clubMember.create({
          data: {
            clubId: club.id,
            userId: hostId,
            role: MemberRole.ADMIN,
            status: MemberStatus.ACTIVE,
          },
        });
      }

      return club;
    });

    // Notify creator that club was created successfully
    await this.notificationsService.createForUser(
      hostId,
      'CLUB',
      'club_creation_approved',
      '',
      {
        clubId: club.id,
        clubSlug: club.slug,
        clubName: club.name,
        action: 'club_creation_approved',
      },
      {
        dedupeKey: `club:${club.id}:creation-approved`,
        conflictMode: 'ONCE',
      }
    );

    await this.activityFeedService.postClubCreated(club, hostId);

    return club;
  }

  /**
   * Update a club
   */
  async updateClub(
    clubId: string,
    userId: string,
    userRole: Role | undefined,
    dto: UpdateClubDto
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
                      userId: userId,
                      role: MemberRole.ADMIN,
                      status: MemberStatus.ACTIVE,
                    },
                  },
                },
              ],
            }),
      },
    });

    if (!club) {
      throw new NotFoundException('Club not found');
    }

    const { schedules, socialLinks, hostUserId, hostName, ...updateData } = dto;
    const leaderData = await this.resolveLeaderUpdate(
      club,
      userRole,
      hostUserId,
      hostName,
      dto.name
    );
    const clubData = { ...updateData, ...leaderData };
    const ownerId = leaderData.hostId ?? club.hostId;

    // Check for duplicate name if name is being changed
    if (dto.name && dto.name !== club.name && ownerId === club.hostId) {
      const existing = await this.prisma.club.findUnique({
        where: {
          hostId_name: { hostId: club.hostId, name: dto.name },
        },
      });

      if (existing) {
        throw new ConflictException('A club with this name already exists');
      }
    }

    // Validate venue exists if provided
    if (dto.defaultVenueId) {
      const venue = await this.prisma.venue.findUnique({
        where: { id: dto.defaultVenueId },
      });
      if (!venue) {
        throw new NotFoundException('Venue not found');
      }
    }

    this.validateRequiredLevels(dto.requiredLevels);

    // If schedules provided, delete old and create new in transaction
    if (schedules !== undefined) {
      const updatedClub = await this.prisma.$transaction(async (tx) => {
        await tx.clubSchedule.deleteMany({ where: { clubId } });

        // Fetch current club info for searchTerms calculation
        const currentClub = await tx.club.findUnique({
          where: { id: clubId },
          select: {
            name: true,
            hostName: true,
            description: true,
            location: true,
            defaultVenueId: true,
          },
        });

        // Fetch venue info if exists
        let venueInfo = '';
        const venueId = clubData.defaultVenueId || currentClub?.defaultVenueId;
        if (venueId) {
          const venue = await tx.venue.findUnique({
            where: { id: venueId },
            select: { name: true, address: true, district: true, city: true },
          });
          if (venue) {
            venueInfo = `${venue.name} ${venue.address} ${venue.district || ''} ${venue.city || ''}`;
          }
        }

        return tx.club.update({
          where: { id: clubId },
          data: {
            ...clubData,
            ...(schedules.length > 0 && {
              schedules: {
                create: schedules.map((s) => ({
                  dayOfWeek: s.dayOfWeek,
                  startTime: s.startTime,
                  endTime: s.endTime,
                  notes: s.notes,
                  isActive: s.isActive ?? true,
                })),
              },
            }),
            ...(socialLinks !== undefined && {
              socialLinks: socialLinks as unknown as Prisma.InputJsonValue,
            }),
            ...(clubData.name ||
            clubData.description ||
            clubData.location ||
            clubData.hostName
              ? {
                  searchTerms: this.generateSearchTerms(
                    clubData.name || currentClub?.name || '',
                    clubData.hostName !== undefined
                      ? clubData.hostName
                      : currentClub?.hostName,
                    clubData.description !== undefined
                      ? clubData.description
                      : currentClub?.description,
                    clubData.location !== undefined
                      ? clubData.location
                      : currentClub?.location,
                    venueInfo
                  ),
                }
              : {}),
          },
          include: {
            schedules: true,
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
                numberOfCourts: true,
              },
            },
          },
        });
      });

      this.notifyNewLeader(club, updatedClub, userId);
      await this.postClubUpdateActivity(club, updatedClub, dto, userId);

      return updatedClub;
    }

    // Fetch current club info for searchTerms calculation
    const currentClub = await this.prisma.club.findUnique({
      where: { id: clubId },
      select: {
        name: true,
        hostName: true,
        description: true,
        location: true,
        defaultVenueId: true,
      },
    });

    // Fetch venue info if exists
    let venueInfo = '';
    const venueId = clubData.defaultVenueId || currentClub?.defaultVenueId;
    if (venueId) {
      const venue = await this.prisma.venue.findUnique({
        where: { id: venueId },
        select: { name: true, address: true, district: true, city: true },
      });
      if (venue) {
        venueInfo = `${venue.name} ${venue.address} ${venue.district || ''} ${venue.city || ''}`;
      }
    }

    const updatedClub = await this.prisma.club.update({
      where: { id: clubId },
      data: {
        ...clubData,
        ...(socialLinks !== undefined && {
          socialLinks: socialLinks as unknown as Prisma.InputJsonValue,
        }),
        ...(clubData.name ||
        clubData.description ||
        clubData.location ||
        clubData.hostName
          ? {
              searchTerms: this.generateSearchTerms(
                clubData.name || currentClub?.name || '',
                clubData.hostName !== undefined
                  ? clubData.hostName
                  : currentClub?.hostName,
                clubData.description !== undefined
                  ? clubData.description
                  : currentClub?.description,
                clubData.location !== undefined
                  ? clubData.location
                  : currentClub?.location,
                venueInfo
              ),
            }
          : {}),
      },
      include: {
        schedules: true,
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
            numberOfCourts: true,
          },
        },
      },
    });

    this.notifyNewLeader(club, updatedClub, userId);
    await this.postClubUpdateActivity(club, updatedClub, dto, userId);

    return updatedClub;
  }

  /**
   * The leader fields an edit may write. Only a system admin changes the
   * leader: picking an account makes it the owner (and an ADMIN member) and
   * drops any typed name; a typed name stays only while the club has no
   * leader account. Club managers send `hostName` from older app versions;
   * it is ignored so it can no longer hide the owner's real name.
   */
  private async resolveLeaderUpdate(
    club: { id: string; hostId: string; name: string },
    userRole: Role | undefined,
    hostUserId: string | undefined,
    hostName: string | undefined,
    newName: string | undefined
  ): Promise<{ hostId?: string; hostName?: string | null }> {
    if (userRole !== Role.ADMIN) return {};
    const leaderId = hostUserId?.trim();
    if (!leaderId) {
      return hostName === undefined
        ? {}
        : { hostName: hostName.trim() || null };
    }
    if (leaderId !== club.hostId) {
      await this.ensureUserExists(leaderId);
      const clash = await this.prisma.club.findUnique({
        where: {
          hostId_name: { hostId: leaderId, name: newName || club.name },
        },
        select: { id: true },
      });
      if (clash && clash.id !== club.id) {
        throw new ConflictException('A club with this name already exists');
      }
    }
    await this.prisma.clubMember.upsert({
      where: { clubId_userId: { clubId: club.id, userId: leaderId } },
      create: {
        clubId: club.id,
        userId: leaderId,
        role: MemberRole.ADMIN,
        status: MemberStatus.ACTIVE,
      },
      update: { role: MemberRole.ADMIN, status: MemberStatus.ACTIVE },
    });
    return { hostId: leaderId, hostName: null };
  }

  private async ensureUserExists(userId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true },
    });
    if (!user) throw new NotFoundException('User not found');
  }

  private notifyNewLeader(
    before: { hostId: string },
    after: { id: string; name: string; hostId: string },
    actorId: string
  ) {
    if (after.hostId === before.hostId) return;
    void this.changeNotifier.leaderAssigned(after, after.hostId, actorId);
  }

  /**
   * Picks the newsfeed post for a club edit: a new logo / cover photo gets its
   * own post, and the generic "club updated" post is only kept when something
   * other than the media changed.
   */
  private async postClubUpdateActivity(
    previous: { logo: string | null; image: string | null },
    updated: Parameters<ActivityFeedService['postClubCoverPhotoUpdated']>[0],
    dto: UpdateClubDto,
    actorId: string
  ): Promise<void> {
    const isLogoChanged =
      dto.logo !== undefined && (dto.logo || null) !== previous.logo;
    const isCoverChanged =
      dto.image !== undefined && (dto.image || null) !== previous.image;

    if (isLogoChanged && updated.logo) {
      await this.activityFeedService.postClubAvatarUpdated(updated, actorId);
    }
    if (isCoverChanged && updated.image) {
      await this.activityFeedService.postClubCoverPhotoUpdated(
        updated,
        actorId
      );
    }

    const mediaKeys = new Set([
      'logo',
      'logoPublicId',
      'image',
      'imagePublicId',
      'images',
      'imagePublicIds',
    ]);
    const hasOtherChanges = Object.entries(dto).some(
      ([key, value]) => value !== undefined && !mediaKeys.has(key)
    );
    if (hasOtherChanges || (!isLogoChanged && !isCoverChanged)) {
      await this.activityFeedService.postClubUpdated(updated, actorId);
    }
  }

  /**
   * Delete a club
   */
  async deleteClub(clubId: string, userId: string, userRole?: Role) {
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
    });

    if (!club) {
      throw new NotFoundException('Club not found');
    }

    const notifyDeleted = await this.changeNotifier.prepareDeletion(
      club,
      userId
    );
    await this.prisma.$transaction(async (tx) => {
      await tx.player.updateMany({
        where: { clubId },
        data: {
          clubId: null,
          isClubMember: false,
        },
      });

      await tx.club.delete({
        where: { id: clubId },
      });
    });
    void notifyDeleted();

    return { success: true };
  }

  // ---- ClubDiscoveryService
  browsePublicClubs(
    ...args: Parameters<ClubDiscoveryService['browsePublicClubs']>
  ) {
    return this.discovery.browsePublicClubs(...args);
  }

  // ---- ClubReadService
  getClubDetails(...args: Parameters<ClubReadService['getClubDetails']>) {
    return this.reads.getClubDetails(...args);
  }

  getClubMembersPaginated(
    ...args: Parameters<ClubReadService['getClubMembersPaginated']>
  ) {
    return this.reads.getClubMembersPaginated(...args);
  }

  getClubs(...args: Parameters<ClubReadService['getClubs']>) {
    return this.reads.getClubs(...args);
  }

  getClub(...args: Parameters<ClubReadService['getClub']>) {
    return this.reads.getClub(...args);
  }

  // ---- ClubUserService
  getUserClubs(...args: Parameters<ClubUserService['getUserClubs']>) {
    return this.userClubs.getUserClubs(...args);
  }

  getUserJoinRequests(
    ...args: Parameters<ClubUserService['getUserJoinRequests']>
  ) {
    return this.userClubs.getUserJoinRequests(...args);
  }

  getUserClubsForHost(
    ...args: Parameters<ClubUserService['getUserClubsForHost']>
  ) {
    return this.userClubs.getUserClubsForHost(...args);
  }

  isUserInClub(...args: Parameters<ClubUserService['isUserInClub']>) {
    return this.userClubs.isUserInClub(...args);
  }

  // ---- ClubJoinRequestsService
  requestToJoinClub(
    ...args: Parameters<ClubJoinRequestsService['requestToJoinClub']>
  ) {
    return this.joinRequests.requestToJoinClub(...args);
  }

  cancelJoinRequest(
    ...args: Parameters<ClubJoinRequestsService['cancelJoinRequest']>
  ) {
    return this.joinRequests.cancelJoinRequest(...args);
  }

  getAllPendingJoinRequests(
    ...args: Parameters<ClubJoinRequestsService['getAllPendingJoinRequests']>
  ) {
    return this.joinRequests.getAllPendingJoinRequests(...args);
  }

  getManagedJoinRequests(
    ...args: Parameters<ClubJoinRequestsService['getManagedJoinRequests']>
  ) {
    return this.joinRequests.getManagedJoinRequests(...args);
  }

  getJoinRequests(
    ...args: Parameters<ClubJoinRequestsService['getJoinRequests']>
  ) {
    return this.joinRequests.getJoinRequests(...args);
  }

  getJoinRequestById(
    ...args: Parameters<ClubJoinRequestsService['getJoinRequestById']>
  ) {
    return this.joinRequests.getJoinRequestById(...args);
  }

  approveJoinRequest(
    ...args: Parameters<ClubJoinRequestsService['approveJoinRequest']>
  ) {
    return this.joinRequests.approveJoinRequest(...args);
  }

  rejectJoinRequest(
    ...args: Parameters<ClubJoinRequestsService['rejectJoinRequest']>
  ) {
    return this.joinRequests.rejectJoinRequest(...args);
  }

  // ---- ClubMembersService
  leaveClub(...args: Parameters<ClubMembersService['leaveClub']>) {
    return this.members.leaveClub(...args);
  }

  getActiveMembers(clubId: string) {
    return this.memberBadges.getActiveMembers(clubId);
  }

  getHeroBadges(clubId: string) {
    return this.memberBadges.getHeroBadges(clubId);
  }

  /** Fire-and-forget after a session is FINISHED; never throws. */
  awardActivityBadges(sessionId: string) {
    return this.badgeAwards.awardForSession(sessionId);
  }

  getClubMembers(...args: Parameters<ClubMembersService['getClubMembers']>) {
    return this.members.getClubMembers(...args);
  }

  addMemberToClub(...args: Parameters<ClubMembersService['addMemberToClub']>) {
    return this.members.addMemberToClub(...args);
  }

  removeMemberFromClub(
    ...args: Parameters<ClubMembersService['removeMemberFromClub']>
  ) {
    return this.members.removeMemberFromClub(...args);
  }

  updateMemberRole(
    ...args: Parameters<ClubMembersService['updateMemberRole']>
  ) {
    return this.members.updateMemberRole(...args);
  }

  searchUsersForClub(
    ...args: Parameters<ClubMembersService['searchUsersForClub']>
  ) {
    return this.members.searchUsersForClub(...args);
  }

  // ---- ClubFeesService
  getClubFees(...args: Parameters<ClubFeesService['getClubFees']>) {
    return this.fees.getClubFees(...args);
  }

  getClubCurrentFees(
    ...args: Parameters<ClubFeesService['getClubCurrentFees']>
  ) {
    return this.fees.getClubCurrentFees(...args);
  }

  getClubFeeForMonth(
    ...args: Parameters<ClubFeesService['getClubFeeForMonth']>
  ) {
    return this.fees.getClubFeeForMonth(...args);
  }

  upsertClubFee(...args: Parameters<ClubFeesService['upsertClubFee']>) {
    return this.fees.upsertClubFee(...args);
  }

  deleteClubFee(...args: Parameters<ClubFeesService['deleteClubFee']>) {
    return this.fees.deleteClubFee(...args);
  }

  getClubMonthlyMembers(
    ...args: Parameters<ClubFeesService['getClubMonthlyMembers']>
  ) {
    return this.fees.getClubMonthlyMembers(...args);
  }

  upsertClubMonthlyMember(
    ...args: Parameters<ClubFeesService['upsertClubMonthlyMember']>
  ) {
    return this.fees.upsertClubMonthlyMember(...args);
  }

  deleteClubMonthlyMember(
    ...args: Parameters<ClubFeesService['deleteClubMonthlyMember']>
  ) {
    return this.fees.deleteClubMonthlyMember(...args);
  }

  isMonthlyMember(...args: Parameters<ClubFeesService['isMonthlyMember']>) {
    return this.fees.isMonthlyMember(...args);
  }

  getPerSessionFee(...args: Parameters<ClubFeesService['getPerSessionFee']>) {
    return this.fees.getPerSessionFee(...args);
  }

  recordAttendance(...args: Parameters<ClubFeesService['recordAttendance']>) {
    return this.fees.recordAttendance(...args);
  }

  // ---- ClubAnnouncementsService
  getClubAnnouncements(
    ...args: Parameters<ClubAnnouncementsService['getClubAnnouncements']>
  ) {
    return this.announcements.getClubAnnouncements(...args);
  }

  createAnnouncement(
    ...args: Parameters<ClubAnnouncementsService['createAnnouncement']>
  ) {
    return this.announcements.createAnnouncement(...args);
  }

  updateAnnouncement(
    ...args: Parameters<ClubAnnouncementsService['updateAnnouncement']>
  ) {
    return this.announcements.updateAnnouncement(...args);
  }

  deleteAnnouncement(
    ...args: Parameters<ClubAnnouncementsService['deleteAnnouncement']>
  ) {
    return this.announcements.deleteAnnouncement(...args);
  }

  // ---- ClubModerationService
  getPendingClubs(
    ...args: Parameters<ClubModerationService['getPendingClubs']>
  ) {
    return this.moderation.getPendingClubs(...args);
  }

  approveClub(...args: Parameters<ClubModerationService['approveClub']>) {
    return this.moderation.approveClub(...args);
  }

  rejectClub(...args: Parameters<ClubModerationService['rejectClub']>) {
    return this.moderation.rejectClub(...args);
  }

  updateActivityBadges(
    ...args: Parameters<ClubModerationService['updateActivityBadges']>
  ) {
    return this.moderation.updateActivityBadges(...args);
  }

  updateClubOperationalStatus(
    ...args: Parameters<ClubModerationService['updateClubOperationalStatus']>
  ) {
    return this.moderation.updateClubOperationalStatus(...args);
  }
}
