import { Injectable } from '@nestjs/common';
import { NotFoundException } from '@nestjs/common';
import {
  Prisma,
  VenueRentalEventType,
  VenueRentalSelectionMode,
  VenueRentalSource,
  VenueRentalStatus,
} from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { VenueAccessService } from '../../venues/venue-access.service';
import {
  CreateManualRentalDto,
  CreateVenueRentalDto,
  ReallocateRentalCourtsDto,
} from '../dto/venue-rental.dto';
import { VenueCourtsService } from '../venue-courts.service';
import { readRentalSegments } from '../rental-segments';
import { VenueRentalPaymentsService } from '../venue-rental-payments.service';
import { VenueRentalCoreService } from './venue-rental-core.service';
import { storedPushText } from '../../notifications/push-localization';
import { PENDING_HOLD_HOURS, RentalWithVenue } from '../venue-rental.constants';

/** Creating rentals (player requests and manual bookings) and court reallocation. */
@Injectable()
export class VenueRentalBookingService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: VenueAccessService,
    private readonly courts: VenueCourtsService,
    private readonly payments: VenueRentalPaymentsService,
    private readonly core: VenueRentalCoreService
  ) {}

  async create(dto: CreateVenueRentalDto, requesterId: string) {
    const request = await this.prisma.$transaction(async (tx) => {
      const quote = await tx.venueRentalQuote.findUnique({
        where: { id: dto.quoteId },
        include: {
          venue: {
            select: { rentalEnabled: true, courtSelectionEnabled: true },
          },
        },
      });
      if (!quote || quote.requesterId !== requesterId)
        throw new NotFoundException('Rental quote not found');
      if (quote.consumedAt)
        throw this.core.conflict(
          'QUOTE_ALREADY_USED',
          'Rental quote has already been used'
        );
      if (quote.expiresAt <= new Date())
        throw this.core.conflict('QUOTE_EXPIRED', 'Rental quote has expired');
      if (!quote.venue.rentalEnabled)
        throw this.core.conflict(
          'RENTAL_DISABLED',
          'Online rental is disabled'
        );

      if (dto.sessionId) {
        await this.core.assertSessionLink(
          tx,
          dto.sessionId,
          requesterId,
          quote.venueId,
          quote.startTime,
          quote.endTime
        );
      }

      const consumed = await tx.venueRentalQuote.updateMany({
        where: {
          id: quote.id,
          consumedAt: null,
          expiresAt: { gt: new Date() },
        },
        data: { consumedAt: new Date() },
      });
      if (!consumed.count) {
        throw this.core.conflict(
          'QUOTE_ALREADY_USED',
          'Rental quote has already been used'
        );
      }
      const created = await tx.venueRentalRequest.create({
        data: {
          venueId: quote.venueId,
          requesterId,
          quoteId: quote.id,
          sessionId: dto.sessionId,
          contactName: dto.contactName.trim(),
          contactPhone: dto.contactPhone.trim(),
          notes: dto.notes?.trim() || null,
          selectionMode: quote.selectionMode,
          requestedCourtIds: quote.requestedCourtIds,
        },
      });
      if (quote.venue.courtSelectionEnabled) {
        // Hold the courts through review — at most a day, and never past
        // the start — instead of freeing them for a second requester.
        const until = new Date(
          Math.min(
            Date.now() + PENDING_HOLD_HOURS * 60 * 60 * 1000,
            quote.startTime.getTime()
          )
        );
        await this.courts.holdForRequest(tx, quote.id, created.id, until);
      }
      await tx.venueRentalEvent.create({
        data: {
          requestId: created.id,
          actorId: requesterId,
          type: VenueRentalEventType.CREATED,
          toStatus: VenueRentalStatus.PENDING,
        },
      });
      return created;
    });

    await this.core.notifyManagers(
      request.venueId,
      'Yêu cầu thuê sân mới',
      'Có một yêu cầu thuê sân mới cần xử lý.',
      request.id,
      `request:${request.id}:created`,
      'rental_request_created'
    );
    return this.core.getRequest(request.id);
  }

  async createManual(dto: CreateManualRentalDto, userId: string, role: string) {
    await this.access.assertManager(dto.venueId, userId, role);
    const venue = await this.prisma.venue.findUnique({
      where: { id: dto.venueId },
      select: {
        timezone: true,
        courtSelectionEnabled: true,
      },
    });
    if (!venue) throw new NotFoundException('Venue not found');
    if (dto.requesterId) {
      const requester = await this.prisma.user.findUnique({
        where: { id: dto.requesterId },
        select: { id: true },
      });
      if (!requester) throw new NotFoundException('Requester not found');
    }
    const priced = await this.core.priceSchedule(
      dto.venueId,
      dto,
      venue.courtSelectionEnabled
    );
    const { calculation, selectionMode, numberOfCourts, segments } = priced;
    const request = await this.prisma.$transaction(async (tx) => {
      const acceptedAt = new Date();
      const snapshot = await this.payments.buildSnapshot(
        tx,
        dto.venueId,
        calculation.totalAmount,
        calculation.startTime,
        acceptedAt,
        true
      );
      const created = await tx.venueRentalRequest.create({
        data: {
          venueId: dto.venueId,
          requesterId: dto.requesterId,
          createdByUserId: userId,
          source: VenueRentalSource.MANUAL,
          status: VenueRentalStatus.CONFIRMED,
          contactName: dto.contactName.trim(),
          contactPhone: dto.contactPhone.trim(),
          notes: dto.notes?.trim() || null,
          selectionMode,
          requestedCourtIds: priced.courtIds,
          confirmedStartTime: calculation.startTime,
          confirmedEndTime: calculation.endTime,
          confirmedNumberOfCourts: numberOfCourts,
          confirmedCustomerType: dto.customerType,
          confirmedAmount: calculation.totalAmount,
          confirmedCurrency: calculation.currency,
          confirmedBreakdown: {
            version: calculation.version,
            items: calculation.breakdown,
          } as unknown as Prisma.InputJsonValue,
          ...(segments
            ? {
                confirmedSegments: segments as unknown as Prisma.InputJsonValue,
              }
            : {}),
          confirmedAt: new Date(),
          reviewedByUserId: userId,
          ...snapshot,
        },
      });
      let allocatedCourtIds: string[] = [];
      if (venue.courtSelectionEnabled) {
        allocatedCourtIds = await this.core.allocateSchedule(
          tx,
          {
            requestId: created.id,
            venueId: dto.venueId,
            timezone: venue.timezone,
          },
          {
            startTime: calculation.startTime,
            endTime: calculation.endTime,
            numberOfCourts,
            selectionMode,
            courtIds: priced.courtIds,
            segments,
          }
        );
        await tx.venueRentalRequest.update({
          where: { id: created.id },
          data: { requestedCourtIds: allocatedCourtIds },
        });
      } else {
        await this.core.lockCapacity(tx, dto.venueId, calculation.startTime);
        await this.core.assertCapacity(
          tx,
          dto.venueId,
          calculation.startTime,
          calculation.endTime,
          numberOfCourts
        );
      }
      await this.core.createEvent(
        tx,
        created.id,
        userId,
        VenueRentalEventType.MANUAL_CREATED,
        null,
        VenueRentalStatus.CONFIRMED,
        allocatedCourtIds.length ? { courtIds: allocatedCourtIds } : undefined
      );
      return created;
    });
    await this.core.notifyRequester(
      dto.requesterId || null,
      'Lịch thuê sân đã được tạo',
      'Quản lý sân đã tạo và xác nhận lịch thuê cho bạn.',
      request.id,
      `request:${request.id}:manual-created`,
      'rental_manual_created'
    );
    return this.core.getRequest(request.id);
  }

  async reallocateCourts(
    id: string,
    dto: ReallocateRentalCourtsDto,
    userId: string,
    role: string
  ) {
    const source = await this.core.getRequest(id);
    await this.access.assertManager(source.venueId, userId, role);
    if (readRentalSegments(source.confirmedSegments)) {
      throw this.core.conflict(
        'MULTI_SEGMENT_UNSUPPORTED',
        'Courts of a multi-segment rental cannot be reallocated'
      );
    }
    if (
      source.status !== VenueRentalStatus.CONFIRMED ||
      !source.confirmedStartTime ||
      !source.confirmedEndTime ||
      !source.confirmedNumberOfCourts ||
      !source.venue.courtSelectionEnabled
    ) {
      this.core.invalidTransition();
    }
    const previousCourtIds = source.courtAllocations.map(
      (allocation) => allocation.courtId
    );
    const courtIds = await this.prisma.$transaction(async (tx) => {
      await this.courts.lockVenueDay(
        tx,
        source.venueId,
        source.confirmedStartTime!,
        source.venue.timezone
      );
      await this.courts.releaseRequestAllocations(tx, id);
      const allocated = await this.courts.allocateRequest(tx, {
        requestId: id,
        venueId: source.venueId,
        startTime: source.confirmedStartTime!,
        endTime: source.confirmedEndTime!,
        numberOfCourts: source.confirmedNumberOfCourts!,
        selectionMode: VenueRentalSelectionMode.SELECT_COURTS,
        courtIds: dto.courtIds,
        timezone: source.venue.timezone,
      });
      await tx.venueRentalRequest.update({
        where: { id },
        data: {
          selectionMode: VenueRentalSelectionMode.SELECT_COURTS,
          requestedCourtIds: allocated,
        },
      });
      await this.core.createEvent(
        tx,
        id,
        userId,
        VenueRentalEventType.COURTS_REALLOCATED,
        VenueRentalStatus.CONFIRMED,
        VenueRentalStatus.CONFIRMED,
        { previousCourtIds, courtIds: allocated }
      );
      return allocated;
    });
    const rental = await this.core.getRequest(id);
    const isSameCourts =
      courtIds.length === previousCourtIds.length &&
      courtIds.every((courtId) => previousCourtIds.includes(courtId));
    if (!isSameCourts) await this.notifyCourtsChanged(rental, userId);
    return { courtIds, rental };
  }

  /** The renter would otherwise walk up to the wrong court. */
  private async notifyCourtsChanged(rental: RentalWithVenue, actorId: string) {
    if (rental.requesterId === actorId || !rental.confirmedStartTime) return;
    const startTime = new Intl.DateTimeFormat('en-GB', {
      day: '2-digit',
      month: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      timeZone: rental.venue.timezone,
    }).format(rental.confirmedStartTime);
    const params = {
      venueName: rental.venue.name,
      startTime,
      courtName: rental.courtAllocations
        .map((allocation) => allocation.court.name)
        .join(', '),
    };
    const { title, message } = storedPushText({
      action: 'rental_courts_changed',
      ...params,
    });
    await this.core.notifyRequester(
      rental.requesterId,
      title,
      message,
      rental.id,
      `request:${rental.id}:courts-changed:${Date.now()}`,
      'rental_courts_changed',
      params
    );
  }
}
