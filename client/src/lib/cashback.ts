/**
 * Cashback a signed-in payer earns on what they paid (tips excluded).
 * Keep in step with server/src/utils/loyalty.ts.
 */
export const CASHBACK_PERCENT = 10;

export function cashbackFor(paidCzk: number) {
  return Math.floor((paidCzk * CASHBACK_PERCENT) / 100);
}
