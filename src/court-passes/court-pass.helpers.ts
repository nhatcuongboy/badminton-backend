import { Prisma } from '@prisma/client';
import { VN_UTC_OFFSET } from '../common/utils/vn-time.utils';
import {
  generateSlug,
  removeVietnameseTones,
} from '../common/utils/string.utils';

/** Fields every court-pass response carries (list, detail, mine). */
export const COURT_PASS_INCLUDE = {
  owner: { select: { id: true, name: true, image: true } },
  venue: {
    select: {
      id: true,
      slug: true,
      name: true,
      address: true,
      lat: true,
      lng: true,
      district: true,
      city: true,
      newAddress: true,
      newDistrict: true,
      newCity: true,
    },
  },
} satisfies Prisma.CourtPassInclude;

/** A user's ACTIVE, not-yet-ended posts are capped to keep the list clean. */
export const MAX_ACTIVE_COURT_PASSES_PER_USER = 10;

/** Start of a Vietnam calendar day (`YYYY-MM-DD`) as a UTC instant. */
export const vietnamDayStart = (isoDay: string): Date =>
  new Date(`${isoDay}T00:00:00${VN_UTC_OFFSET}`);

/** Start of the Vietnam day after `isoDay`, for an inclusive end bound. */
export const vietnamNextDayStart = (isoDay: string): Date =>
  new Date(vietnamDayStart(isoDay).getTime() + 24 * 60 * 60 * 1000);

/**
 * Personal phone numbers are 10 digits (the app and web cap the field at 10
 * and normalise pasted "+84 …" forms). Returns null when it is not one.
 */
export function normalizeVietnamPhone(raw: string): string | null {
  let digits = raw.replace(/\D/g, '');
  if (digits.startsWith('84') && digits.length === 11) {
    digits = `0${digits.slice(2)}`;
  }
  return /^0\d{9}$/.test(digits) ? digits : null;
}

export function buildCourtPassSearchTerms(parts: Array<string | null>) {
  return removeVietnameseTones(parts.filter(Boolean).join(' ')).toLowerCase();
}

/** Random suffix keeps slugs unique without a lookup loop. */
export function buildCourtPassSlug(placeName: string | null) {
  const base = generateSlug(`pass san ${placeName ?? ''}`) || 'pass-san';
  return `${base.slice(0, 60)}-${Math.random().toString(36).substring(2, 8)}`;
}
