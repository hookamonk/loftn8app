import type { MenuSection, PaymentMethod, Prisma } from "@prisma/client";
import { paidQtyByOrderItemId, unpaidLines } from "./paymentAllocation";

/**
 * A table's bill in a shift: the shift's orders at the table (whichever of
 * its sessions they hang on), the bills confirmed, and the lines still owed.
 * The one read behind the waiter's table screen, the waiter's bill, the
 * guest's bill and "is the table paid". `sections`: only lines of these menu
 * sections (the hookah master sees his own).
 */
export async function loadTableBill(
  db: Prisma.TransactionClient,
  params: { tableId: number; shiftId: string; sections?: MenuSection[] | null }
) {
  const inSections: Prisma.OrderItemWhereInput | undefined = params.sections
    ? { menuItem: { category: { section: { in: params.sections } } } }
    : undefined;
  const [orders, payments] = await Promise.all([
    db.order.findMany({
      where: {
        tableId: params.tableId,
        status: { not: "CANCELLED" },
        session: { shiftId: params.shiftId },
        ...(inSections ? { items: { some: inSections } } : {}),
      },
      orderBy: { createdAt: "asc" },
      select: {
        id: true,
        createdAt: true,
        status: true,
        items: {
          where: inSections,
          select: {
            id: true,
            qty: true,
            priceCzk: true,
            comment: true,
            menuItem: { select: { id: true, name: true, nameCs: true, description: true } },
          },
        },
      },
    }),
    db.paymentRequest.findMany({
      where: { tableId: params.tableId, status: "CONFIRMED", session: { shiftId: params.shiftId } },
      select: {
        status: true,
        createdAt: true,
        confirmedAt: true,
        itemsJson: true,
        confirmation: { select: { itemsJson: true, createdAt: true } },
      },
    }),
  ]);
  return { orders, payments, lines: unpaidLines(orders, payments) };
}

/**
 * Run under the table's row lock, right before a bill with these lines is
 * written or confirmed: can they still be collected at this table?
 * - "changed": a line was moved to another table, removed, or its order cancelled;
 * - "paid": more of a line than is still unpaid (ordered − confirmed this shift);
 * - null: every line can be billed.
 * A bill computed a moment before another one for the same lines was
 * confirmed is caught here, so no line is ever collected twice.
 */
export async function staleBillLines(
  tx: Prisma.TransactionClient,
  params: { tableId: number; shiftId: string; lines: ReadonlyArray<{ orderItemId: string; qty: number }> }
): Promise<"changed" | "paid" | null> {
  if (params.lines.length === 0) return null;
  const billQty = new Map<string, number>();
  for (const line of params.lines) {
    billQty.set(line.orderItemId, (billQty.get(line.orderItemId) ?? 0) + line.qty);
  }
  const ordered = await tx.orderItem.findMany({
    where: { id: { in: Array.from(billQty.keys()) } },
    select: { id: true, qty: true, order: { select: { tableId: true, status: true } } },
  });
  const orderOf = new Map(ordered.map((row) => [row.id, row.order]));
  for (const orderItemId of billQty.keys()) {
    const order = orderOf.get(orderItemId);
    if (!order || order.tableId !== params.tableId || order.status === "CANCELLED") return "changed";
  }
  const confirmedAtTable = await tx.paymentRequest.findMany({
    where: { tableId: params.tableId, status: "CONFIRMED", session: { shiftId: params.shiftId } },
    select: { status: true, itemsJson: true, confirmation: { select: { itemsJson: true } } },
  });
  const orderedQty = new Map(ordered.map((row) => [row.id, row.qty]));
  const paidQty = paidQtyByOrderItemId(confirmedAtTable);
  for (const [orderItemId, qty] of billQty) {
    const unpaid = (orderedQty.get(orderItemId) ?? 0) - (paidQty.get(orderItemId) ?? 0);
    if (qty > unpaid) return "paid";
  }
  return null;
}

/** The table's bill waiting to be paid in this shift (there is at most one). */
export function pendingBillWhere(tableId: number, shiftId: string): Prisma.PaymentRequestWhereInput {
  return { tableId, status: "PENDING", session: { shiftId } };
}

export function findPendingBill(tx: Prisma.TransactionClient, tableId: number, shiftId: string) {
  return tx.paymentRequest.findFirst({
    where: pendingBillWhere(tableId, shiftId),
    orderBy: { createdAt: "desc" },
    select: { id: true, sessionId: true },
  });
}

/**
 * Under the table's row lock: one bill waiting per table — `existing` (from
 * findPendingBill, the caller decided it may be replaced) is re-issued with
 * these lines, otherwise a new bill is made. `tipCzk` undefined keeps the
 * bill's tip. Cashback is decided only at confirmation.
 */
export async function writePendingBill(
  tx: Prisma.TransactionClient,
  existing: { id: string } | null,
  bill: {
    tableId: number;
    sessionId: string;
    method: PaymentMethod;
    billTotalCzk: number;
    useLoyalty: boolean;
    itemsJson: Prisma.InputJsonValue;
    tipCzk?: number;
  }
) {
  const data = {
    sessionId: bill.sessionId,
    method: bill.method,
    billTotalCzk: bill.billTotalCzk,
    useLoyalty: bill.useLoyalty,
    loyaltyAppliedCzk: 0,
    itemsJson: bill.itemsJson,
  };
  if (existing) {
    // Guarded write: staff may have cancelled it a moment ago.
    const updated = await tx.paymentRequest.updateMany({
      where: { id: existing.id, status: "PENDING" },
      data: { ...data, ...(bill.tipCzk === undefined ? {} : { tipCzk: bill.tipCzk }) },
    });
    if (updated.count > 0) {
      return { payment: await tx.paymentRequest.findUniqueOrThrow({ where: { id: existing.id } }), reissued: true };
    }
    // Cancelled meanwhile: no bill waits any more, a new one is made (the
    // table lock still keeps it the only one).
  }
  const payment = await tx.paymentRequest.create({
    data: { ...data, tableId: bill.tableId, tipCzk: bill.tipCzk ?? 0 },
  });
  return { payment, reissued: false };
}
