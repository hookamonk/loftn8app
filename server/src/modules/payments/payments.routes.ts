import { Router } from "express";
import { z } from "zod";
import { prisma } from "../../db/prisma";
import { asyncHandler } from "../../utils/asyncHandler";
import { validate } from "../../middleware/validate";
import { guestSessionAuth } from "../../middleware/auth/guestSession";
import { requireUser } from "../../middleware/auth/requireUser";
import { notifyPaymentRequested, notifyPaymentMethodChanged } from "../staff/push.service";
import { emitGuestEvent } from "../guest/guestEvents";
import { HttpError } from "../../utils/httpError";
import { summarizeLoyalty } from "../../utils/loyalty";
import { findPendingBill, loadTableBill, pendingBillWhere, staleBillLines, writePendingBill } from "./billLines";
import { attachSessionToOpenShiftOrThrow, lockOpenShift } from "../staff/shiftCache";
import { emitStaffEvent } from "../staff/staffEvents";

export const paymentsRouter = Router();

// Tip is an absolute amount in CZK chosen by the guest (5 %, 10 % or custom).
// Upper bound is a sanity cap, not a business rule.
const TIP_MAX_CZK = 100_000;
const TipSchema = z.number().int().min(0).max(TIP_MAX_CZK);

const RequestPaymentSchema = z.object({
  method: z.enum(["CARD", "CASH"]),
  useLoyalty: z.boolean().optional(),
  tipCzk: TipSchema.optional(),
  items: z
    .array(
      z.object({
        orderItemId: z.string().min(1),
        qty: z.number().int().min(1),
      })
    )
    .min(1)
    .max(300)
    .optional(),
});

paymentsRouter.post(
  "/request",
  guestSessionAuth,
  requireUser,
  validate(RequestPaymentSchema),
  asyncHandler(async (req, res) => {
    const session = req.guestSession!;
    // Without an open shift the bill would span the table's whole history.
    const attachedSession = await attachSessionToOpenShiftOrThrow(session.id);
    const shiftId = attachedSession.shiftId;

    const body = req.body as z.infer<typeof RequestPaymentSchema>;
    if (body.items) {
      const seen = new Set<string>();
      for (const line of body.items) {
        if (seen.has(line.orderItemId)) {
          throw new HttpError(400, "DUPLICATE_LINE", "The same item is selected twice");
        }
        seen.add(line.orderItemId);
      }
    }
    const [bill, loyaltyTxns] = await Promise.all([
      loadTableBill(prisma, { tableId: session.tableId, shiftId }),
      session.userId
        ? prisma.loyaltyTransaction.findMany({
            where: { userId: session.userId, venueId: session.table.venueId },
            select: { cashbackCzk: true, redeemedAmountCzk: true, availableAt: true, createdAt: true },
          })
        : Promise.resolve([]),
    ]);

    // The bill is paid once everything still owed has been served (the same
    // rule the guest app shows): an order paid upfront but not yet served
    // doesn't hold up the rest.
    if (bill.lines.some((line) => line.order.status !== "DELIVERED")) {
      throw new HttpError(409, "ORDER_NOT_READY", "Order is still being prepared");
    }

    const canUseLoyalty = Boolean(body.useLoyalty) && summarizeLoyalty(loyaltyTxns).availableCzk > 0;
    const payableItems = bill.lines.map(({ item, qty }) => ({
      orderItemId: item.id,
      menuItemId: item.menuItem.id,
      name: item.menuItem.name,
      nameCs: item.menuItem.nameCs ?? null,
      qty,
      unitPriceCzk: item.priceCzk,
      totalCzk: qty * item.priceCzk,
      comment: item.comment ?? undefined,
    }));

    if (!payableItems.length) {
      throw new HttpError(409, "NOTHING_TO_PAY", "Nothing left to pay in this tab");
    }

    const requestedItems = body.items
      ? body.items
      : payableItems.map((item) => ({ orderItemId: item.orderItemId, qty: item.qty }));

    const payableMap = new Map(payableItems.map((item) => [item.orderItemId, item]));
    const selection = requestedItems.map((selected) => {
      const source = payableMap.get(selected.orderItemId);
      if (!source) {
        throw new HttpError(400, "ITEM_NOT_PAYABLE", "Some selected items are not payable");
      }
      if (selected.qty > source.qty) {
        throw new HttpError(400, "ITEM_QTY_INVALID", "Some selected quantities are invalid");
      }

      return { ...source, qty: selected.qty, totalCzk: selected.qty * source.unitPriceCzk };
    });

    const billTotalCzk = selection.reduce((sum, item) => sum + item.totalCzk, 0);
    if (billTotalCzk <= 0) {
      throw new HttpError(400, "EMPTY_PAYMENT_SELECTION", "Select at least one item to pay");
    }

    // One PENDING bill per table: "find the open one → update it, or create"
    // runs under a lock on the table row, so two phones (or a phone and the
    // waiter) asking at the same moment can't both create a bill.
    const { payment, reissued } = await prisma.$transaction(async (tx) => {
      // NO KEY UPDATE: serialises bill writers on this table but doesn't block
      // orders / calls / sessions being inserted for it (their FK check).
      await tx.$queryRaw`SELECT id FROM "Table" WHERE id = ${session.tableId} FOR NO KEY UPDATE`;
      await lockOpenShift(tx, shiftId);
      // The lines were read before the lock: the waiter may have settled them
      // (or moved them) in between. Never bill a line twice.
      const stale = await staleBillLines(tx, { tableId: session.tableId, shiftId, lines: selection });
      if (stale === "changed") throw new HttpError(409, "ITEM_NOT_PAYABLE", "Some selected items are not payable");
      if (stale === "paid") throw new HttpError(409, "ITEM_ALREADY_PAID", "Some selected items are already paid");

      // Somebody else's bill (another phone, or the waiter's) is never taken
      // over: its lines, tip and cashback stay as that payer chose.
      const existing = await findPendingBill(tx, session.tableId, shiftId);
      if (existing && existing.sessionId !== session.id) {
        throw new HttpError(409, "PAYMENT_PENDING", "Someone at your table has already asked for the bill");
      }
      return writePendingBill(tx, existing, {
        tableId: session.tableId,
        sessionId: session.id,
        method: body.method,
        billTotalCzk,
        useLoyalty: canUseLoyalty,
        tipCzk: body.tipCzk ?? 0,
        itemsJson: selection,
      });
    }, { timeout: 15000, maxWait: 5000 });

    // Always notify staff — even when we reused an existing PENDING row — so a
    // (re)submitted payment never goes unannounced.
    void notifyPaymentRequested(payment.id).catch((e) => {
      console.warn(reissued ? "push notifyPaymentRequested (update) failed" : "push notifyPaymentRequested failed", e);
    });

    emitGuestEvent(session.tableId, "payment-requested");

    res.json({ ok: true, payment });
  })
);

/** The guest's own bill still waiting for staff (this shift). */
function findOwnPendingPayment(session: { id: string; tableId: number }, shiftId: string) {
  return prisma.paymentRequest.findFirst({
    where: { ...pendingBillWhere(session.tableId, shiftId), sessionId: session.id },
    orderBy: { createdAt: "desc" },
    select: { id: true },
  });
}

/**
 * Change a bill only while it is still PENDING — in one guarded write, so a
 * confirmation or cancellation that just happened is never overwritten.
 */
async function updatePendingPayment(id: string, data: { method?: "CARD" | "CASH"; tipCzk?: number }) {
  const updated = await prisma.paymentRequest.updateMany({ where: { id, status: "PENDING" }, data });
  if (updated.count === 0) {
    throw new HttpError(409, "PAYMENT_NOT_PENDING", "Payment request is not pending");
  }
  return prisma.paymentRequest.findUniqueOrThrow({ where: { id } });
}

// Guest changes the method of their own PENDING payment (card ↔ cash) without
// re-selecting items — keeps the existing bill/selection.
const ChangeMethodSchema = z.object({ method: z.enum(["CARD", "CASH"]) });

paymentsRouter.post(
  "/method",
  guestSessionAuth,
  requireUser,
  validate(ChangeMethodSchema),
  asyncHandler(async (req, res) => {
    const session = req.guestSession!;
    const { method } = req.body as z.infer<typeof ChangeMethodSchema>;
    const attachedSession = await attachSessionToOpenShiftOrThrow(session.id);

    const existing = await findOwnPendingPayment(session, attachedSession.shiftId);
    if (!existing) {
      throw new HttpError(404, "NO_PENDING_PAYMENT", "No pending payment to update");
    }

    const updated = await updatePendingPayment(existing.id, { method });

    emitGuestEvent(session.tableId, "payment-method-changed");
    void notifyPaymentMethodChanged(updated.id).catch((e) => {
      console.warn("push notifyPaymentMethodChanged failed", e);
    });

    res.json({ ok: true, payment: updated });
  })
);

// Guest changes the tip on their own PENDING payment (e.g. the bill was issued
// by the waiter, or they changed their mind). Staff see the new total at once.
const ChangeTipSchema = z.object({ tipCzk: TipSchema });

paymentsRouter.post(
  "/tip",
  guestSessionAuth,
  requireUser,
  validate(ChangeTipSchema),
  asyncHandler(async (req, res) => {
    const session = req.guestSession!;
    const { tipCzk } = req.body as z.infer<typeof ChangeTipSchema>;
    const attachedSession = await attachSessionToOpenShiftOrThrow(session.id);

    const existing = await findOwnPendingPayment(session, attachedSession.shiftId);
    if (!existing) {
      throw new HttpError(404, "NO_PENDING_PAYMENT", "No pending payment to update");
    }

    const updated = await updatePendingPayment(existing.id, { tipCzk });

    emitGuestEvent(session.tableId, "payment-tip-changed");
    // Silent refresh for the staff table screen — no push, no beep.
    emitStaffEvent(session.table.venueId, { kind: "DATA_CHANGED" });

    res.json({ ok: true, payment: updated });
  })
);
