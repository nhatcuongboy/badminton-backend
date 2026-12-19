import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  VenueCourtBlockType,
  VenueCourtStatus,
  VenueCustomerType,
  VenueRentalAllocationStatus,
  VenueRentalStatus,
} from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { VenueAccessService } from '../../venues/venue-access.service';
import { readRentalSegments } from '../rental-segments';
import { rentalPaymentState } from '../rental-payment-state';
import { VenuePricingService } from '../venue-pricing.service';
import { VenueCourtCalendarService } from './venue-court-calendar.service';
import { COURT_SLOT_MINUTES } from '../court-slot.constant';

/** Public and manager day schedules with slot prices. */
@Injectable()
export class VenueCourtScheduleService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: VenueAccessService,
    private readonly pricing: VenuePricingService,
    private readonly calendar: VenueCourtCalendarService
  ) {}

  /**
   * [viewerId] is optional (the route is public). When given, cells held by
   * the viewer's own live quote come back `mine: true`: still UNAVAILABLE to
   * everyone else, but the viewer's client keeps them selectable instead of
   * showing their own selection as taken after a refresh.
   */
  async publicSchedule(
    venueId: string,
    date: string,
    customerType: VenueCustomerType,
    viewerId?: string
  ) {
    const result = await this.buildSchedule(venueId, date, false);
    const myQuoteIds = viewerId
      ? new Set(
          (
            await this.prisma.venueRentalQuote.findMany({
              where: {
                venueId,
                requesterId: viewerId,
                consumedAt: null,
                expiresAt: { gt: new Date() },
              },
              select: { id: true },
            })
          ).map((quote) => quote.id)
        )
      : new Set<string>();
    if (!result.courtSelectionEnabled) {
      throw new ConflictException({
        code: 'COURT_SELECTION_DISABLED',
        message: 'Visual court selection is not enabled for this venue',
      });
    }
    const prices = await this.getSlotPrices(
      venueId,
      result.timezone,
      date,
      result.slots,
      customerType
    );
    return {
      venueId,
      timezone: result.timezone,
      slotMinutes: COURT_SLOT_MINUTES,
      operatingWindow: result.operatingWindow,
      courts: result.courts.map((court) => ({
        id: court.id,
        name: court.name,
        code: court.code,
        slots: court.slots.map((slot) => ({
          startMinute: slot.startMinute,
          endMinute: slot.endMinute,
          status: slot.status === 'AVAILABLE' ? 'AVAILABLE' : 'UNAVAILABLE',
          ...('heldQuoteId' in slot &&
          typeof slot.heldQuoteId === 'string' &&
          myQuoteIds.has(slot.heldQuoteId)
            ? { mine: true }
            : {}),
        })),
      })),
      slots: result.slots.map((slot, index) => ({
        ...slot,
        pricePerHour: prices[index],
      })),
    };
  }

  async managerSchedule(
    venueId: string,
    date: string,
    userId: string,
    role: string
  ) {
    await this.access.assertManager(venueId, userId, role);
    return this.buildSchedule(venueId, date, true);
  }

  private async buildSchedule(venueId: string, date: string, manager: boolean) {
    const venue = await this.prisma.venue.findUnique({
      where: { id: venueId },
      select: {
        timezone: true,
        courtSelectionEnabled: true,
        courts: {
          where: { status: VenueCourtStatus.ACTIVE },
          orderBy: [{ displayOrder: 'asc' }, { name: 'asc' }],
        },
      },
    });
    if (!venue) throw new NotFoundException('Venue not found');
    const dayOfWeek = this.calendar.dayOfWeek(date);
    const periods = await this.prisma.venueOperatingPeriod.findMany({
      where: { venueId, dayOfWeek },
      orderBy: { startMinute: 'asc' },
    });
    const firstMinute = periods.length
      ? Math.min(...periods.map((item) => item.startMinute))
      : 0;
    const lastMinute = periods.length
      ? Math.max(...periods.map((item) => item.endMinute))
      : 1440;
    const startTime = this.calendar.toUtc(date, firstMinute, venue.timezone);
    const endTime = this.calendar.toUtc(date, lastMinute, venue.timezone);
    const [blocks, allocations] = await Promise.all([
      this.prisma.venueCourtBlock.findMany({
        where: {
          venueId,
          startTime: { lt: endTime },
          endTime: { gt: startTime },
        },
      }),
      this.prisma.venueRentalCourtAllocation.findMany({
        where: {
          venueId,
          startTime: { lt: endTime },
          endTime: { gt: startTime },
          OR: [
            { status: VenueRentalAllocationStatus.CONFIRMED },
            { status: VenueRentalAllocationStatus.RESERVED },
            {
              status: VenueRentalAllocationStatus.HELD,
              expiresAt: { gt: new Date() },
            },
          ],
        },
        include: {
          request: {
            select: {
              id: true,
              contactName: true,
              contactPhone: true,
              status: true,
              confirmedAmount: true,
              noShowAt: true,
              // Only the manager board reads money: it marks each booking
              // paid / deposit in / unpaid at a glance.
              ...(manager
                ? {
                    transactions: {
                      select: {
                        direction: true,
                        status: true,
                        amount: true,
                        isAdjustment: true,
                      },
                    },
                  }
                : {}),
            },
          },
        },
      }),
    ]);
    const pending = manager
      ? await this.prisma.venueRentalRequest.findMany({
          where: {
            venueId,
            status: {
              in: [
                VenueRentalStatus.PENDING,
                VenueRentalStatus.COUNTER_OFFERED,
              ],
            },
            quote: {
              startTime: { lt: endTime },
              endTime: { gt: startTime },
            },
          },
          include: { quote: true },
        })
      : [];

    const slots: Array<{ startMinute: number; endMinute: number }> = [];
    for (
      let minute = firstMinute;
      minute < lastMinute;
      minute += COURT_SLOT_MINUTES
    ) {
      slots.push({
        startMinute: minute,
        endMinute: Math.min(minute + COURT_SLOT_MINUTES, lastMinute),
      });
    }

    const courts = venue.courts.map((court) => ({
      id: court.id,
      name: court.name,
      code: court.code,
      displayOrder: court.displayOrder,
      slots: slots.map((slot) => {
        const slotStart = this.calendar.toUtc(
          date,
          slot.startMinute,
          venue.timezone
        );
        const slotEnd = this.calendar.toUtc(
          date,
          slot.endMinute,
          venue.timezone
        );
        const isOpen = periods.some(
          (period) =>
            period.startMinute <= slot.startMinute &&
            period.endMinute >= slot.endMinute
        );
        const block = blocks.find(
          (item) =>
            (!item.courtId || item.courtId === court.id) &&
            item.startTime < slotEnd &&
            item.endTime > slotStart
        );
        const allocation = allocations.find(
          (item) =>
            item.courtId === court.id &&
            item.startTime < slotEnd &&
            item.endTime > slotStart
        );
        const pendingRequest = pending.find((item) => {
          if (!item.quote) return false;
          // A multi-segment request only covers its own court × time pieces,
          // not the whole envelope.
          const segments = readRentalSegments(item.quote.segments);
          if (segments) {
            return segments.some(
              (segment) =>
                segment.courtIds.includes(court.id) &&
                new Date(segment.startTime) < slotEnd &&
                new Date(segment.endTime) > slotStart
            );
          }
          return (
            item.requestedCourtIds.includes(court.id) &&
            item.quote.startTime < slotEnd &&
            item.quote.endTime > slotStart
          );
        });
        let status = 'AVAILABLE';
        if (!isOpen) status = 'CLOSED';
        else if (block)
          status =
            block.type === VenueCourtBlockType.MAINTENANCE
              ? 'MAINTENANCE'
              : 'CLOSED';
        else if (allocation)
          status =
            allocation.status === VenueRentalAllocationStatus.HELD
              ? 'HELD'
              : allocation.status === VenueRentalAllocationStatus.RESERVED
                ? 'RESERVED'
                : 'BOOKED';
        else if (pendingRequest) status = 'PENDING_REQUEST';
        return {
          ...slot,
          status,
          // A live quote hold (not yet a request) — the public view tells
          // its owner these cells are theirs.
          ...(!manager &&
          allocation?.status === VenueRentalAllocationStatus.HELD &&
          allocation.quoteId &&
          !allocation.requestId
            ? { heldQuoteId: allocation.quoteId }
            : {}),
          ...(manager
            ? {
                blockId: block?.id,
                blockReason: block?.reason,
                requestId:
                  allocation?.requestId || pendingRequest?.id || undefined,
                contactName:
                  allocation?.request?.contactName ||
                  pendingRequest?.contactName ||
                  undefined,
                contactPhone:
                  allocation?.request?.contactPhone ||
                  pendingRequest?.contactPhone ||
                  undefined,
                paymentState:
                  allocation?.request &&
                  allocation.status !== VenueRentalAllocationStatus.HELD &&
                  'transactions' in allocation.request
                    ? rentalPaymentState({
                        confirmedAmount: allocation.request.confirmedAmount,
                        transactions: allocation.request.transactions,
                      })
                    : undefined,
                isNoShow: allocation?.request?.noShowAt ? true : undefined,
              }
            : {}),
        };
      }),
    }));
    return {
      venueId,
      timezone: venue.timezone,
      courtSelectionEnabled: venue.courtSelectionEnabled,
      slotMinutes: COURT_SLOT_MINUTES,
      operatingWindow: { startMinute: firstMinute, endMinute: lastMinute },
      slots,
      courts,
    };
  }

  private async getSlotPrices(
    venueId: string,
    timezone: string,
    date: string,
    slots: Array<{ startMinute: number; endMinute: number }>,
    customerType: VenueCustomerType
  ) {
    return Promise.all(
      slots.map(async (slot) => {
        try {
          const calculation = await this.pricing.calculate(venueId, {
            startTime: this.calendar.toUtc(date, slot.startMinute, timezone),
            endTime: this.calendar.toUtc(date, slot.endMinute, timezone),
            numberOfCourts: 1,
            customerType,
          });
          return calculation.breakdown[0]?.pricePerHour ?? null;
        } catch {
          return null;
        }
      })
    );
  }
}
