import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { ClubStatus, ClubOperationalStatus, Role } from '@prisma/client';
import { NotificationsService } from '../../notifications/notifications.service';
import { ClubAccessService } from './club-access.service';
import { ClubChangeNotifierService } from './club-change-notifier.service';

/** Admin review of new clubs and operational status changes. */
@Injectable()
export class ClubModerationService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly notificationsService: NotificationsService,
    private readonly clubAccess: ClubAccessService,
    private readonly changeNotifier: ClubChangeNotifierService
  ) {}

  async getPendingClubs() {
    return this.prisma.club.findMany({
      where: { status: ClubStatus.PENDING },
      include: {
        host: {
          select: {
            id: true,
            name: true,
            email: true,
            image: true,
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  async approveClub(id: string) {
    const club = await this.prisma.club.findUnique({
      where: { id },
    });

    if (!club) {
      throw new NotFoundException('Club not found');
    }

    const updatedClub = await this.prisma.club.update({
      where: { id },
      data: {
        status: ClubStatus.APPROVED,
        rejectionReason: null,
      },
    });

    // Send notification to club creator
    await this.notificationsService.createForUser(
      club.hostId,
      'CLUB',
      'club_approved',
      '',
      {
        clubId: club.id,
        clubSlug: club.slug,
        clubName: club.name,
        action: 'club_approved',
      },
      {
        dedupeKey: `club:${club.id}:approved`,
        conflictMode: 'ONCE',
      }
    );

    return updatedClub;
  }

  async rejectClub(id: string, reason: string) {
    const club = await this.prisma.club.findUnique({
      where: { id },
    });

    if (!club) {
      throw new NotFoundException('Club not found');
    }

    const updatedClub = await this.prisma.club.update({
      where: { id },
      data: {
        status: ClubStatus.REJECTED,
        rejectionReason: reason,
      },
    });

    // Send notification to club creator
    await this.notificationsService.createForUser(
      club.hostId,
      'CLUB',
      'club_rejected',
      '',
      {
        clubId: club.id,
        clubSlug: club.slug,
        clubName: club.name,
        rejectionReason: reason,
        action: 'club_rejected',
      },
      {
        dedupeKey: `club:${club.id}:rejected`,
        conflictMode: 'ONCE',
      }
    );

    return updatedClub;
  }

  // ===========================================
  // Operational Status Management
  // ===========================================

  /**
   * Update a club's operational status.
   * - Host can toggle ACTIVE <-> INACTIVE.
   * - Only ADMIN can set DISSOLVED (irreversible).
   */
  async updateClubOperationalStatus(
    clubId: string,
    userId: string,
    userRole: Role,
    operationalStatus: ClubOperationalStatus
  ) {
    // DISSOLVED is admin-only and irreversible
    if (
      operationalStatus === ClubOperationalStatus.DISSOLVED &&
      userRole !== Role.ADMIN
    ) {
      throw new ForbiddenException('Only admins can dissolve a club');
    }

    await this.clubAccess.ensureManagedClub(clubId, userId, userRole);

    const club = await this.prisma.club.findUnique({ where: { id: clubId } });

    // Prevent un-dissolving
    if (club?.operationalStatus === ClubOperationalStatus.DISSOLVED) {
      throw new BadRequestException('A dissolved club cannot be reactivated');
    }

    const updated = await this.prisma.club.update({
      where: { id: clubId },
      data: { operationalStatus },
    });
    if (club) {
      void this.changeNotifier.statusChanged(club, operationalStatus, userId);
    }
    return updated;
  }

  /** The club's "Hiện nhãn hoạt động" switch; any club manager. */
  async updateActivityBadges(
    clubId: string,
    userId: string,
    userRole: Role,
    enabled: boolean
  ) {
    await this.clubAccess.ensureManagedClub(clubId, userId, userRole);
    return this.prisma.club.update({
      where: { id: clubId },
      data: { showActivityBadges: enabled },
      select: { id: true, showActivityBadges: true },
    });
  }
}
