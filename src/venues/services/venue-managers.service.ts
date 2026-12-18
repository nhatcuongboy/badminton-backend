import { Injectable, Logger } from '@nestjs/common';
import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import {
  Prisma,
  Role,
  VenueManagerRole,
  NotificationType,
} from '@prisma/client';
import { NotificationsService } from '../../notifications/notifications.service';
import { storedPushText } from '../../notifications/push-localization';
import { PrismaService } from '../../prisma/prisma.service';
import { VenueAccessService } from '../venue-access.service';
import {
  AddVenueManagerDto,
  UpdateVenueManagerDto,
  UpdateVenueRentalSettingsDto,
} from '../dto/venue-management.dto';

/** Venue managers (owner/staff roles) and rental settings. */
@Injectable()
export class VenueManagersService {
  private readonly logger = new Logger(VenueManagersService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly venueAccess: VenueAccessService,
    private readonly notifications: NotificationsService
  ) {}

  async findManagedByUser(userId: string, role: string) {
    if (role === Role.ADMIN) {
      return this.prisma.venue.findMany({
        orderBy: { name: 'asc' },
        include: {
          managers: {
            include: {
              user: {
                select: { id: true, name: true, email: true, image: true },
              },
            },
          },
        },
      });
    }
    return this.prisma.venue.findMany({
      where: { managers: { some: { userId } } },
      orderBy: { name: 'asc' },
      include: {
        managers: {
          where: { userId },
          select: { id: true, role: true, userId: true },
        },
      },
    });
  }

  async findManagers(venueId: string, userId: string, role: string) {
    await this.venueAccess.assertManager(venueId, userId, role);
    return this.prisma.venueManager.findMany({
      where: { venueId },
      include: {
        user: {
          select: {
            id: true,
            name: true,
            email: true,
            image: true,
            role: true,
          },
        },
      },
      orderBy: [{ role: 'asc' }, { createdAt: 'asc' }],
    });
  }

  async searchManagerCandidates(
    venueId: string,
    query: string,
    userId: string,
    role: string
  ) {
    await this.venueAccess.assertOwner(venueId, userId, role);
    const value = query.trim();
    if (value.length < 2) return [];
    return this.prisma.user.findMany({
      where: {
        managedVenues: { none: { venueId } },
        OR: [
          { name: { contains: value, mode: 'insensitive' } },
          { email: { contains: value, mode: 'insensitive' } },
          { phone: { contains: value } },
        ],
      },
      select: {
        id: true,
        name: true,
        email: true,
        phone: true,
        image: true,
        role: true,
      },
      take: 20,
      orderBy: { name: 'asc' },
    });
  }

  async addManager(
    venueId: string,
    dto: AddVenueManagerDto,
    userId: string,
    role: string
  ) {
    await this.venueAccess.assertOwner(venueId, userId, role);
    await this.venueAccess.ensureVenue(venueId);
    const user = await this.prisma.user.findUnique({
      where: { id: dto.userId },
      select: { id: true },
    });
    if (!user) throw new NotFoundException('User not found');
    try {
      const manager = await this.prisma.venueManager.create({
        data: { venueId, userId: dto.userId, role: dto.role },
        include: {
          user: {
            select: {
              id: true,
              name: true,
              email: true,
              image: true,
              role: true,
            },
          },
          venue: { select: { name: true } },
        },
      });
      // Otherwise the person only finds out by stumbling on the manage menu.
      if (dto.userId !== userId) {
        void this.notifications
          .createForUser(
            dto.userId,
            NotificationType.VENUE_REQUEST,
            'Bạn được giao quản lý sân',
            `Bạn đã được thêm vào đội quản lý sân "${manager.venue.name}".`,
            {
              action: 'venue_manager_assigned',
              venueId,
              venueName: manager.venue.name,
            }
          )
          .catch(() => undefined);
      }
      return manager;
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        throw new ConflictException('User already manages this venue');
      }
      throw error;
    }
  }

  async updateManager(
    venueId: string,
    managerId: string,
    dto: UpdateVenueManagerDto,
    userId: string,
    role: string
  ) {
    await this.venueAccess.assertOwner(venueId, userId, role);
    const manager = await this.prisma.venueManager.findFirst({
      where: { id: managerId, venueId },
    });
    if (!manager) throw new NotFoundException('Venue manager not found');
    if (
      manager.role === VenueManagerRole.OWNER &&
      dto.role !== VenueManagerRole.OWNER
    ) {
      await this.assertCanRemoveOwner(venueId);
    }
    const updated = await this.prisma.venueManager.update({
      where: { id: managerId },
      data: { role: dto.role },
      include: {
        user: {
          select: {
            id: true,
            name: true,
            email: true,
            image: true,
            role: true,
          },
        },
      },
    });
    if (dto.role !== manager.role && manager.userId !== userId) {
      void this.notifyTeamChange(venueId, manager.userId, {
        action: 'venue_manager_role_updated',
        ...(dto.role === VenueManagerRole.OWNER && { isOwner: 'true' }),
      });
    }
    return updated;
  }

  async removeManager(
    venueId: string,
    managerId: string,
    userId: string,
    role: string
  ) {
    await this.venueAccess.assertOwner(venueId, userId, role);
    const manager = await this.prisma.venueManager.findFirst({
      where: { id: managerId, venueId },
    });
    if (!manager) throw new NotFoundException('Venue manager not found');
    if (manager.role === VenueManagerRole.OWNER)
      await this.assertCanRemoveOwner(venueId);
    await this.prisma.venueManager.delete({ where: { id: managerId } });
    if (manager.userId !== userId) {
      void this.notifyTeamChange(venueId, manager.userId, {
        action: 'venue_manager_removed',
      });
    }
    return { message: 'Venue manager removed successfully' };
  }

  /** Best effort: a failed notification never fails the owner's change. */
  private async notifyTeamChange(
    venueId: string,
    recipientId: string,
    change: { action: string; isOwner?: string }
  ) {
    try {
      const venue = await this.prisma.venue.findUnique({
        where: { id: venueId },
        select: { name: true },
      });
      const data = { ...change, venueId, venueName: venue?.name ?? '' };
      const { title, message } = storedPushText(data);
      await this.notifications.createForUser(
        recipientId,
        NotificationType.VENUE_REQUEST,
        title,
        message,
        data
      );
    } catch (error) {
      this.logger.warn(`Venue team notification failed: ${String(error)}`);
    }
  }

  async updateRentalSettings(
    venueId: string,
    dto: UpdateVenueRentalSettingsDto,
    userId: string,
    role: string
  ) {
    await this.venueAccess.assertOwner(venueId, userId, role);
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: dto.timezone }).format();
    } catch {
      throw new BadRequestException('Invalid venue timezone');
    }
    if (dto.rentalEnabled) {
      const venue = await this.prisma.venue.findUnique({
        where: { id: venueId },
        select: {
          numberOfCourts: true,
          hourlyRateFixed: true,
          hourlyRateWalkIn: true,
          _count: {
            select: {
              managers: { where: { role: VenueManagerRole.OWNER } },
              priceBooks: { where: { isActive: true } },
            },
          },
        },
      });
      if (!venue) throw new NotFoundException('Venue not found');
      if (!venue.numberOfCourts || venue._count.managers < 1) {
        throw new BadRequestException(
          'Venue capacity and at least one owner are required'
        );
      }
      if (
        venue._count.priceBooks < 1 &&
        !venue.hourlyRateFixed &&
        !venue.hourlyRateWalkIn
      ) {
        throw new BadRequestException(
          'An active price book or legacy price is required'
        );
      }
    }
    if (dto.courtSelectionEnabled) {
      if (!dto.rentalEnabled) {
        throw new BadRequestException(
          'Online rental must be enabled before visual court selection'
        );
      }
      const readiness = await this.prisma.venue.findUnique({
        where: { id: venueId },
        select: {
          scheduleNeedsReview: true,
          _count: {
            select: {
              courts: { where: { status: 'ACTIVE' } },
              operatingPeriods: true,
              rentalRequests: {
                where: {
                  status: 'CONFIRMED',
                  confirmedEndTime: { gt: new Date() },
                  courtAllocations: { none: { status: 'CONFIRMED' } },
                },
              },
            },
          },
        },
      });
      if (
        !readiness ||
        readiness.scheduleNeedsReview ||
        readiness._count.courts < 1 ||
        readiness._count.operatingPeriods < 1 ||
        readiness._count.rentalRequests > 0
      ) {
        throw new BadRequestException({
          code: 'COURT_SCHEDULE_NOT_READY',
          message:
            'Review inventory and operating hours, then allocate all future bookings',
        });
      }
    }
    return this.prisma.venue.update({
      where: { id: venueId },
      data: {
        rentalEnabled: dto.rentalEnabled,
        timezone: dto.timezone,
        ...(dto.courtSelectionEnabled !== undefined
          ? { courtSelectionEnabled: dto.courtSelectionEnabled }
          : {}),
      },
    });
  }

  private async assertCanRemoveOwner(venueId: string) {
    const venue = await this.prisma.venue.findUnique({
      where: { id: venueId },
      select: {
        rentalEnabled: true,
        _count: {
          select: { managers: { where: { role: VenueManagerRole.OWNER } } },
        },
      },
    });
    if (venue?.rentalEnabled && venue._count.managers <= 1) {
      throw new ConflictException(
        'Cannot remove the final owner while online rental is enabled'
      );
    }
  }
}
