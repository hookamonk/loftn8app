import type { MenuSection, PaymentMethod, TicketStatus } from "@prisma/client";
import { prisma } from "../../db/prisma";
import { portionOf } from "../../utils/portion";
import { parsePaymentItemsJson } from "../payments/paymentAllocation";
import { toPublicTable } from "./tableView";

/**
 * «История» for the waiters and the manager: the current shift, for control.
 *
 *   orders  every «Отправить заказ»: when, which table, who sent it, what, the
 *           sum, where each station's part is now, what was taken off
 *   bills   every paid bill: when, which table, who paid, card / cash, the
 *           sum, cashback, tip, who took the money, what was in it
 *
 * Read-only. Older shifts are in the manager's reports.
 */

// A busy night stays far below; the newest come first.
const LIMIT = 500;
const SECTION_ORDER: MenuSection[] = ["DISHES", "DRINKS", "HOOKAH"];

export type OrderHistoryEntry = {
  id: string;
  at: Date;
  table: string;
  by: string | null;
  comment: string | null;
  totalCzk: number;
  parts: Array<{ station: MenuSection; status: Exclude<TicketStatus, "READY">; doneAt: Date | null }>;
  lines: Array<{
    id: string;
    station: MenuSection;
    name: string;
    portion: string | null;
    qty: number;
    priceCzk: number;
    comment: string | null;
    picks: Array<{ id: string; name: string; qty: number; comment: string | null }>;
  }>;
  cancelled: Array<{ id: string; at: Date; name: string; qty: number; totalCzk: number; reason: string | null; by: string }>;
};

export async function shiftOrderHistory(shiftId: string): Promise<OrderHistoryEntry[]> {
  const tickets = await prisma.stationTicket.findMany({
    where: { shiftId },
    orderBy: [{ createdAt: "desc" }, { id: "asc" }],
    // Up to three tickets (kitchen, bar, hookahs) per order sent.
    take: LIMIT * SECTION_ORDER.length,
    select: {
      id: true,
      orderId: true,
      station: true,
      status: true,
      createdAt: true,
      readyAt: true,
      servedAt: true,
      cancelledAt: true,
      comment: true,
      table: { select: { code: true, label: true } },
      createdBy: { select: { username: true } },
      items: {
        orderBy: { id: "asc" },
        select: {
          id: true,
          qty: true,
          priceCzk: true,
          comment: true,
          parentItemId: true,
          menuItem: { select: { name: true, description: true } },
        },
      },
      cancellations: {
        // One «Удалить» writes its lines at the same moment: the id keeps them in order.
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        select: {
          id: true,
          createdAt: true,
          name: true,
          qty: true,
          priceCzk: true,
          reason: true,
          cancelledBy: { select: { username: true } },
        },
      },
    },
  });

  // One send = one moment (see createStationTickets): its tickets share the
  // order and the time to the millisecond.
  const sends = new Map<string, typeof tickets>();
  for (const ticket of tickets) {
    const key = `${ticket.orderId}|${ticket.createdAt.getTime()}`;
    const parts = sends.get(key);
    if (parts) parts.push(ticket);
    else sends.set(key, [ticket]);
  }

  return Array.from(sends.values())
    .slice(0, LIMIT)
    .map((unsorted) => {
      const parts = [...unsorted].sort((a, b) => SECTION_ORDER.indexOf(a.station) - SECTION_ORDER.indexOf(b.station));
      const first = parts[0];
      const lines = parts.flatMap((part) =>
        part.items
          .filter((item) => !item.parentItemId)
          .map((item) => ({
            id: item.id,
            station: part.station,
            name: item.menuItem.name,
            portion: portionOf(item.menuItem.description),
            qty: item.qty,
            priceCzk: item.priceCzk,
            comment: item.comment,
            // A sushi set's picks, under the set.
            picks: part.items
              .filter((pick) => pick.parentItemId === item.id)
              .map((pick) => ({ id: pick.id, name: pick.menuItem.name, qty: pick.qty, comment: pick.comment })),
          }))
      );
      return {
        id: first.id,
        at: first.createdAt,
        table: toPublicTable(first.table).code,
        by: first.createdBy?.username ?? null,
        comment: first.comment,
        totalCzk: lines.reduce((sum, line) => sum + line.qty * line.priceCzk, 0),
        parts: parts.map((part) => {
          // READY is from before «Готово» meant served: done all the same.
          const status = part.status === "READY" ? ("SERVED" as const) : part.status;
          return {
            station: part.station,
            status,
            doneAt: status === "SERVED" ? part.servedAt ?? part.readyAt : status === "CANCELLED" ? part.cancelledAt : null,
          };
        }),
        lines,
        cancelled: parts.flatMap((part) =>
          part.cancellations.map((c) => ({
            id: c.id,
            at: c.createdAt,
            name: c.name,
            qty: c.qty,
            totalCzk: c.qty * c.priceCzk,
            reason: c.reason,
            by: c.cancelledBy.username,
          }))
        ),
      };
    });
}

export type BillHistoryEntry = {
  id: string;
  at: Date;
  table: string;
  /** The guest whose account it was; null — paid without an account. */
  guest: string | null;
  method: PaymentMethod;
  billTotalCzk: number;
  cashbackCzk: number;
  amountCzk: number;
  tipCzk: number;
  by: string;
  lines: Array<{ name: string; qty: number; totalCzk: number }>;
};

/** The same bills as the shift report: every payment at the venue since the shift opened. */
export async function shiftBillHistory(shift: { venueId: number; openedAt: Date }): Promise<BillHistoryEntry[]> {
  const rows = await prisma.paymentConfirmation.findMany({
    where: { venueId: shift.venueId, createdAt: { gte: shift.openedAt } },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: LIMIT,
    select: {
      id: true,
      createdAt: true,
      method: true,
      billTotalCzk: true,
      amountCzk: true,
      loyaltyAppliedCzk: true,
      tipCzk: true,
      itemsJson: true,
      staff: { select: { username: true } },
      user: { select: { name: true } },
      paymentRequest: {
        select: {
          itemsJson: true,
          table: { select: { code: true, label: true } },
          session: { select: { user: { select: { name: true } } } },
        },
      },
    },
  });

  return rows.map((row) => {
    const guest = row.user?.name?.trim() || row.paymentRequest.session.user?.name?.trim() || null;
    return {
      id: row.id,
      at: row.createdAt,
      table: toPublicTable(row.paymentRequest.table).code,
      guest,
      method: row.method,
      billTotalCzk: row.billTotalCzk,
      cashbackCzk: row.loyaltyAppliedCzk,
      amountCzk: row.amountCzk,
      tipCzk: row.tipCzk,
      by: row.staff.username,
      // What was confirmed (the bill's own lines if the confirmation kept none).
      lines: parsePaymentItemsJson(row.itemsJson ?? row.paymentRequest.itemsJson).map((line) => ({
        name: line.name,
        qty: line.qty,
        totalCzk: line.totalCzk,
      })),
    };
  });
}
