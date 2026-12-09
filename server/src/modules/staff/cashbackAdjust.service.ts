import type { Prisma } from "@prisma/client";
import { isUniqueViolation, prisma } from "../../db/prisma";
import { HttpError } from "../../utils/httpError";
import { lockCashback, nextPragueMidnight, spendCashback, summarizeLoyalty } from "../../utils/loyalty";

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

/**
 * An operation already applied under this id (the screen sent it again after
 * a lost answer): true — nothing more to do. The same id for another guest or
 * venue is refused.
 */
async function alreadyApplied(
  clientOpId: string | undefined,
  userId: string,
  venueId: number,
  db: Prisma.TransactionClient = prisma
) {
  if (!clientOpId) return false;
  const done = await db.loyaltyAdjustment.findUnique({
    where: { clientOpId },
    select: { userId: true, venueId: true },
  });
  if (!done) return false;
  if (done.userId !== userId || done.venueId !== venueId) {
    throw new HttpError(409, "OPERATION_ID_USED", "Операция уже записана для другого гостя — обновите страницу");
  }
  return true;
}

export async function adjustGuestCashback(params: {
  userId: string;
  venueId: number;
  staffId: string;
  action: "credit" | "debit";
  amountCzk: number;
  reason?: string | null;
  /** The screen's id for this one operation: a repeat is applied once. */
  clientOpId?: string;
}) {
  const { userId, venueId, staffId, action, amountCzk, clientOpId } = params;
  if (!Number.isInteger(amountCzk) || amountCzk < 1 || amountCzk > CASHBACK_ADJUST_MAX_CZK) {
    throw new HttpError(400, "AMOUNT_INVALID", `Сумма — от 1 до ${CASHBACK_ADJUST_MAX_CZK} Kč`);
  }
  await guestOrThrow(userId);
  if (await alreadyApplied(clientOpId, userId, venueId)) return guestCashback(userId, venueId);

  const reason = params.reason?.trim() || null;
  const now = new Date();

  try {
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
          data: { venueId, userId, staffId, amountCzk, reason, clientOpId, loyaltyTxnId: txn.id },
        });
        return;
      }

      const rows = await lockCashback(tx, userId, venueId);
      // The same operation sent again while the first was still running: it
      // waited for the rows above and now sees that one done — not a balance
      // too low for a second write-off.
      if (await alreadyApplied(clientOpId, userId, venueId, tx)) return;
      const total = rows.reduce((sum, row) => sum + Math.max(row.cashbackCzk - row.redeemedAmountCzk, 0), 0);
      if (amountCzk > total) {
        throw new HttpError(409, "CASHBACK_TOO_LOW", `У гостя на балансе только ${total} Kč`);
      }
      await spendCashback(tx, rows, amountCzk, { now, includeLater: true });
      await tx.loyaltyAdjustment.create({
        data: { venueId, userId, staffId, amountCzk: -amountCzk, reason, clientOpId },
      });
    });
  } catch (error) {
    // The same operation sent twice at once: the other request applied it
    // (the unique clientOpId rolled this one back whole).
    if (!(clientOpId && isUniqueViolation(error) && (await alreadyApplied(clientOpId, userId, venueId)))) throw error;
  }

  return guestCashback(userId, venueId);
}
