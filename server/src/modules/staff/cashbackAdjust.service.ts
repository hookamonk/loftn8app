import { prisma } from "../../db/prisma";
import { HttpError } from "../../utils/httpError";
import { effectiveAvailableAt, nextPragueMidnight, summarizeLoyalty } from "../../utils/loyalty";

/**
 * Admin only: credit a guest a cashback bonus by hand, or write some off.
 * Cashback is kept per venue, so every operation names one.
 *
 *   «Начислить» — a bonus of its own, usable from the next day (like cashback
 *                 earned on a bill), spent at the till like any cashback.
 *   «Списать»   — taken off the balance at once: what the guest can spend now
 *                 first, then what becomes usable later. Never more than they have.
 *
 * Every operation is kept in LoyaltyAdjustment: who, when, how much, why.
 */

export const CASHBACK_ADJUST_MAX_CZK = 100_000;

async function guestOrThrow(userId: string) {
  const user = await prisma.user.findFirst({
    where: { id: userId, role: "USER" },
    select: { id: true, name: true, email: true, phone: true },
  });
  if (!user) throw new HttpError(404, "GUEST_NOT_FOUND", "Гость не найден");
  return user;
}

/** The guest's cashback at one venue and the admin's hand-made operations there. */
export async function guestCashback(userId: string, venueId: number) {
  const user = await guestOrThrow(userId);
  const [txns, adjustments] = await Promise.all([
    prisma.loyaltyTransaction.findMany({
      where: { userId, venueId },
      select: { cashbackCzk: true, redeemedAmountCzk: true, availableAt: true, createdAt: true },
    }),
    prisma.loyaltyAdjustment.findMany({
      where: { userId, venueId },
      orderBy: { createdAt: "desc" },
      take: 100,
      select: { id: true, amountCzk: true, reason: true, createdAt: true, staff: { select: { username: true } } },
    }),
  ]);
  const balance = summarizeLoyalty(txns);
  return {
    user,
    availableCzk: balance.availableCzk,
    pendingCzk: balance.pendingCzk,
    nextAvailableAt: balance.nextAvailableAt,
    adjustments: adjustments.map((row) => ({
      id: row.id,
      amountCzk: row.amountCzk,
      reason: row.reason,
      createdAt: row.createdAt,
      staff: row.staff.username,
    })),
  };
}

export async function adjustGuestCashback(params: {
  userId: string;
  venueId: number;
  staffId: string;
  action: "credit" | "debit";
  amountCzk: number;
  reason?: string | null;
}) {
  const { userId, venueId, staffId, action, amountCzk } = params;
  if (!Number.isInteger(amountCzk) || amountCzk < 1 || amountCzk > CASHBACK_ADJUST_MAX_CZK) {
    throw new HttpError(400, "AMOUNT_INVALID", `Сумма — от 1 до ${CASHBACK_ADJUST_MAX_CZK} Kč`);
  }
  await guestOrThrow(userId);
  const reason = params.reason?.trim() || null;
  const now = new Date();

  await prisma.$transaction(async (tx) => {
    if (action === "credit") {
      const txn = await tx.loyaltyTransaction.create({
        data: {
          venueId,
          userId,
          staffId,
          paymentConfirmationId: null,
          baseAmountCzk: 0,
          cashbackCzk: amountCzk,
          // Usable from the next day, like cashback earned on a bill.
          availableAt: nextPragueMidnight(now),
        },
        select: { id: true },
      });
      await tx.loyaltyAdjustment.create({
        data: { venueId, userId, staffId, amountCzk, reason, loyaltyTxnId: txn.id },
      });
      return;
    }

    // The same lock a payment takes before spending cashback: the two never
    // spend the same crowns at once.
    await tx.$queryRaw`SELECT id FROM "LoyaltyTransaction" WHERE "userId" = ${userId} AND "venueId" = ${venueId} FOR UPDATE`;
    const txns = await tx.loyaltyTransaction.findMany({
      where: { userId, venueId },
      select: { id: true, cashbackCzk: true, redeemedAmountCzk: true, availableAt: true, createdAt: true },
    });
    const left = txns
      .map((txn) => ({
        id: txn.id,
        redeemed: txn.redeemedAmountCzk,
        remaining: Math.max(txn.cashbackCzk - txn.redeemedAmountCzk, 0),
        at: effectiveAvailableAt(txn).getTime(),
      }))
      .filter((txn) => txn.remaining > 0)
      // What the guest can spend now first (oldest first), then what comes later.
      .sort((a, b) => Number(a.at > now.getTime()) - Number(b.at > now.getTime()) || a.at - b.at);

    const total = left.reduce((sum, txn) => sum + txn.remaining, 0);
    if (amountCzk > total) {
      throw new HttpError(409, "CASHBACK_TOO_LOW", `У гостя на балансе только ${total} Kč`);
    }

    let toTake = amountCzk;
    for (const txn of left) {
      if (toTake <= 0) break;
      const take = Math.min(txn.remaining, toTake);
      await tx.loyaltyTransaction.update({
        where: { id: txn.id },
        data: { redeemedAmountCzk: txn.redeemed + take, redeemedAt: now },
      });
      toTake -= take;
    }
    await tx.loyaltyAdjustment.create({
      data: { venueId, userId, staffId, amountCzk: -amountCzk, reason },
    });
  });

  return guestCashback(userId, venueId);
}
