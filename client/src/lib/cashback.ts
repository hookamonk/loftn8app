/** Cashback a signed-in payer earns on what they paid (tips excluded) — as on the server. */
export const CASHBACK_PERCENT = 10;

export function cashbackFor(paidCzk: number) {
  return Math.floor((paidCzk * CASHBACK_PERCENT) / 100);
}
