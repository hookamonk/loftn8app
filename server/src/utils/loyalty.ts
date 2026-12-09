import type { Prisma } from "@prisma/client";

const PRAGUE_TZ = "Europe/Prague";

/** Cashback a signed-in payer earns on what they paid (tips excluded). */
export const CASHBACK_PERCENT = 10;

/** Cashback earned on what was paid, whole crowns rounded down (client lib/cashback.ts mirrors it). */
export function cashbackFor(paidCzk: number) {
  return Math.floor((paidCzk * CASHBACK_PERCENT) / 100);
}

type LoyaltyLike = {
  cashbackCzk: number;
  redeemedAmountCzk?: number | null;
  availableAt: Date | string;
  createdAt?: Date | string;
};

export function nextPragueMidnight(from: Date) {
  const pragueNow = toZonedDate(from, PRAGUE_TZ);
  const next = new Date(pragueNow);
  next.setHours(24, 0, 0, 0);
  return fromZonedDate(next, PRAGUE_TZ);
}

/** Midnight that started the current day in Prague (DST-safe). */
export function startOfPragueDay(from: Date) {
  const pragueNow = toZonedDate(from, PRAGUE_TZ);
  const start = new Date(pragueNow);
  start.setHours(0, 0, 0, 0);
  return fromZonedDate(start, PRAGUE_TZ);
}

export function summarizeLoyalty(transactions: LoyaltyLike[], now = new Date()) {
  let availableCzk = 0;
  let pendingCzk = 0;
  let nextAvailableAt: Date | null = null;

  for (const txn of transactions) {
    const availableAt = effectiveAvailableAt(txn);
    const remaining = Math.max(txn.cashbackCzk - (txn.redeemedAmountCzk ?? 0), 0);
    if (!remaining) continue;

    if (availableAt.getTime() <= now.getTime()) {
      availableCzk += remaining;
      continue;
    }

    pendingCzk += remaining;
    if (!nextAvailableAt || availableAt.getTime() < nextAvailableAt.getTime()) {
      nextAvailableAt = availableAt;
    }
  }

  return {
    availableCzk,
    pendingCzk,
    nextAvailableAt,
  };
}

export function effectiveAvailableAt(txn: LoyaltyLike) {
  const rawAvailableAt = new Date(txn.availableAt);

  if (!txn.createdAt) {
    return rawAvailableAt;
  }

  const minAvailableAt = nextPragueMidnight(new Date(txn.createdAt));
  return rawAvailableAt.getTime() >= minAvailableAt.getTime() ? rawAvailableAt : minAvailableAt;
}

type CashbackRow = {
  id: string;
  cashbackCzk: number;
  redeemedAmountCzk: number;
  availableAt: Date;
  createdAt: Date;
};

/**
 * A guest's cashback rows at one venue, locked until the transaction ends:
 * a payment and an admin write-off never spend the same crowns at once (the
 * second waits, then reads what the first left).
 */
export async function lockCashback(tx: Prisma.TransactionClient, userId: string, venueId: number): Promise<CashbackRow[]> {
  await tx.$queryRaw`SELECT id FROM "LoyaltyTransaction" WHERE "userId" = ${userId} AND "venueId" = ${venueId} FOR UPDATE`;
  return tx.loyaltyTransaction.findMany({
    where: { userId, venueId },
    select: { id: true, cashbackCzk: true, redeemedAmountCzk: true, availableAt: true, createdAt: true },
  });
}

/**
 * Take `amountCzk` off rows read by lockCashback: what is usable at `now`
 * first, oldest first; with `includeLater`, then what becomes usable later.
 * The caller has checked the balance covers it.
 */
export async function spendCashback(
  tx: Prisma.TransactionClient,
  rows: CashbackRow[],
  amountCzk: number,
  opts: { now: Date; includeLater?: boolean; confirmationId?: string }
) {
  const nowMs = opts.now.getTime();
  const spendable = rows
    .map((row) => ({
      row,
      at: effectiveAvailableAt(row).getTime(),
      left: Math.max(row.cashbackCzk - row.redeemedAmountCzk, 0),
    }))
    .filter((entry) => entry.left > 0 && (opts.includeLater || entry.at <= nowMs))
    .sort((a, b) => Number(a.at > nowMs) - Number(b.at > nowMs) || a.at - b.at);

  let toTake = amountCzk;
  for (const { row, left } of spendable) {
    if (toTake <= 0) break;
    const take = Math.min(left, toTake);
    await tx.loyaltyTransaction.update({
      where: { id: row.id },
      data: {
        redeemedAmountCzk: row.redeemedAmountCzk + take,
        redeemedAt: opts.now,
        ...(opts.confirmationId ? { redeemedInPaymentConfirmationId: opts.confirmationId } : {}),
      },
    });
    toTake -= take;
  }
  // Never a discount the balance didn't pay for: roll the whole write back.
  if (toTake > 0) throw new Error(`Cashback short by ${toTake} Kč`);
}

function toZonedDate(date: Date, timeZone: string) {
  return new Date(date.toLocaleString("en-US", { timeZone }));
}

function fromZonedDate(date: Date, timeZone: string) {
  const local = new Date(date.toLocaleString("en-US", { timeZone }));
  return new Date(date.getTime() + (date.getTime() - local.getTime()));
}
