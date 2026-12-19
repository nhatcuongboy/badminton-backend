import {
  VenueRentalTransactionDirection,
  VenueRentalTransactionStatus,
} from '@prisma/client';

/**
 * How far a booking's money has come, for the manager's court board:
 * - PAID: nothing left to collect (or nothing to pay);
 * - PROOF_SUBMITTED: a transfer proof waits for the manager's review;
 * - PARTIAL: some money in (usually the deposit), more still owed;
 * - UNPAID: nothing approved yet.
 *
 * Mirrors the payment summary's `outstanding`: approved money in, less
 * price-drop adjustments, against the confirmed amount.
 */
export type RentalPaymentState =
  | 'PAID'
  | 'PROOF_SUBMITTED'
  | 'PARTIAL'
  | 'UNPAID';

export function rentalPaymentState(request: {
  confirmedAmount: number | null;
  transactions: Array<{
    direction: VenueRentalTransactionDirection;
    status: VenueRentalTransactionStatus;
    amount: number;
    isAdjustment: boolean;
  }>;
}): RentalPaymentState {
  const approvedIn = request.transactions
    .filter(
      (item) =>
        item.direction === VenueRentalTransactionDirection.IN &&
        item.status === VenueRentalTransactionStatus.APPROVED
    )
    .reduce((sum, item) => sum + item.amount, 0);
  const adjusted = request.transactions
    .filter(
      (item) =>
        item.isAdjustment &&
        item.status !== VenueRentalTransactionStatus.CANCELLED
    )
    .reduce((sum, item) => sum + item.amount, 0);
  const outstanding = (request.confirmedAmount || 0) - approvedIn + adjusted;
  if (outstanding <= 0) return 'PAID';
  const hasProof = request.transactions.some(
    (item) =>
      item.direction === VenueRentalTransactionDirection.IN &&
      item.status === VenueRentalTransactionStatus.SUBMITTED
  );
  if (hasProof) return 'PROOF_SUBMITTED';
  return approvedIn > 0 ? 'PARTIAL' : 'UNPAID';
}
