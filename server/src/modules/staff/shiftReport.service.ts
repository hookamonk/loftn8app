import type { MenuSection, PaymentMethod } from "@prisma/client";
import { prisma } from "../../db/prisma";
import { HttpError } from "../../utils/httpError";
import { venueNameBySlug, venueShortNameBySlug } from "../../config/venues";
import { paidQtyByOrderItemId } from "../payments/paymentAllocation";
import { needsAccept } from "./roles";
import { toPublicTable } from "./tableView";

/**
 * The shift report the manager reconciles with Septim at closing.
 *
 * Money = payments CONFIRMED in the app during the shift (by confirmation
 * time, so it is what actually went into the terminal and the cash drawer).
 * Orders = everything punched in at the venue during the shift. The gap
 * between the two ("not paid in the app") is what was settled elsewhere,
 * i.e. in Septim, or is still open.
 */

const SECTION_ORDER: MenuSection[] = ["DISHES", "DRINKS", "HOOKAH"];

function secondsBetween(from: Date | null, to: Date | null) {
  if (!from || !to) return null;
  return Math.max(0, Math.round((to.getTime() - from.getTime()) / 1000));
}

function average(values: Array<number | null>) {
  const real = values.filter((value): value is number => value !== null);
  if (!real.length) return null;
  return Math.round(real.reduce((sum, value) => sum + value, 0) / real.length);
}

type MethodTotals = { count: number; amountCzk: number; tipCzk: number; totalCzk: number };

/**
 * Where the shift's money window ends: its closing time; "now" while it is
 * open. A closed shift with no closing time recorded must never swallow the
 * payments of the shifts after it, so its window ends where it began.
 */
function shiftEnd(shift: { status: "OPEN" | "CLOSED"; openedAt: Date; closedAt: Date | null }, now = new Date()) {
  return shift.closedAt ?? (shift.status === "OPEN" ? now : shift.openedAt);
}

function emptyTotals(): MethodTotals {
  return { count: 0, amountCzk: 0, tipCzk: 0, totalCzk: 0 };
}

export async function buildShiftReport(shiftId: string) {
  const shift = await prisma.shift.findUnique({
    where: { id: shiftId },
    select: {
      id: true,
      venueId: true,
      status: true,
      openedAt: true,
      closedAt: true,
      venue: { select: { slug: true } },
      openedByManager: { select: { username: true } },
      closedByManager: { select: { username: true } },
    },
  });
  if (!shift) throw new HttpError(404, "SHIFT_NOT_FOUND", "Shift not found");

  const until = shiftEnd(shift);

  const [confirmations, orders, tickets, cancellations, shiftPayments, attached] = await Promise.all([
    prisma.paymentConfirmation.findMany({
      where: { venueId: shift.venueId, createdAt: { gte: shift.openedAt, lte: until } },
      orderBy: { createdAt: "asc" },
      select: {
        id: true,
        createdAt: true,
        method: true,
        billTotalCzk: true,
        amountCzk: true,
        loyaltyAppliedCzk: true,
        tipCzk: true,
        staff: { select: { username: true } },
        user: { select: { name: true } },
        paymentRequest: { select: { table: { select: { id: true, code: true, label: true } } } },
      },
    }),
    prisma.order.findMany({
      where: { session: { shiftId: shift.id }, status: { not: "CANCELLED" } },
      select: {
        id: true,
        table: { select: { id: true, code: true, label: true } },
        items: {
          // The sold dishes: a sushi set counts as the set, not its picks.
          where: { parentItemId: null },
          select: {
            id: true,
            qty: true,
            priceCzk: true,
            menuItem: { select: { id: true, name: true, station: true, category: { select: { section: true } } } },
          },
        },
      },
    }),
    prisma.stationTicket.findMany({
      where: { shiftId: shift.id, status: { not: "CANCELLED" } },
      select: { station: true, status: true, createdAt: true, acceptedAt: true, readyAt: true, servedAt: true },
    }),
    prisma.orderItemCancellation.findMany({
      where: { order: { session: { shiftId: shift.id } } },
      // One «Удалить» writes its lines at the same moment: the id keeps them in order.
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      select: {
        id: true,
        createdAt: true,
        name: true,
        qty: true,
        priceCzk: true,
        reason: true,
        table: { select: { code: true, label: true } },
        cancelledBy: { select: { username: true } },
      },
    }),
    // What the guests' bills in this shift already covered, line by line.
    prisma.paymentRequest.findMany({
      where: { status: "CONFIRMED", session: { shiftId: shift.id } },
      select: { status: true, itemsJson: true, confirmation: { select: { itemsJson: true } } },
    }),
    // Guests a waiter or manager attached to a table by hand, with what they paid.
    prisma.guestSession.findMany({
      where: { shiftId: shift.id, boundById: { not: null } },
      orderBy: { boundAt: "asc" },
      select: {
        boundById: true,
        boundAt: true,
        table: { select: { code: true, label: true } },
        user: { select: { name: true, cardNumber: true } },
        payments: {
          where: { status: "CONFIRMED" },
          select: { confirmation: { select: { amountCzk: true, loyaltyTxn: { select: { cashbackCzk: true } } } } },
        },
      },
    }),
  ]);
  const attachedBy = new Map(
    (
      await prisma.staffUser.findMany({
        where: { id: { in: attached.map((row) => row.boundById!).filter(Boolean) } },
        select: { id: true, username: true },
      })
    ).map((staff) => [staff.id, staff.username])
  );

  /* ---- money ---- */
  const byMethod: Record<PaymentMethod, MethodTotals> = { CARD: emptyTotals(), CASH: emptyTotals() };
  let billTotalCzk = 0;
  let cashbackCzk = 0;
  for (const c of confirmations) {
    const bucket = byMethod[c.method];
    bucket.count += 1;
    bucket.amountCzk += c.amountCzk;
    bucket.tipCzk += c.tipCzk;
    bucket.totalCzk += c.amountCzk + c.tipCzk;
    billTotalCzk += c.billTotalCzk;
    cashbackCzk += c.loyaltyAppliedCzk;
  }
  const revenueCzk = byMethod.CARD.amountCzk + byMethod.CASH.amountCzk;
  const tipsCzk = byMethod.CARD.tipCzk + byMethod.CASH.tipCzk;

  /* ---- orders, lines and what stayed unpaid in the app ---- */
  const paidQty = paidQtyByOrderItemId(shiftPayments);
  const itemsById = new Map<number, { menuItemId: number; name: string; station: MenuSection; qty: number; totalCzk: number }>();
  const unpaidByTable = new Map<number, { table: string; totalCzk: number }>();
  let orderedCzk = 0;
  let itemsQty = 0;

  for (const order of orders) {
    const table = toPublicTable(order.table);
    for (const item of order.items) {
      const lineTotal = item.qty * item.priceCzk;
      orderedCzk += lineTotal;
      itemsQty += item.qty;

      const entry = itemsById.get(item.menuItem.id) ?? {
        menuItemId: item.menuItem.id,
        name: item.menuItem.name,
        // The station that made it (a dessert the bar serves counts for the bar).
        station: item.menuItem.station ?? item.menuItem.category.section,
        qty: 0,
        totalCzk: 0,
      };
      entry.qty += item.qty;
      entry.totalCzk += lineTotal;
      itemsById.set(item.menuItem.id, entry);

      const unpaid = Math.max(item.qty - (paidQty.get(item.id) ?? 0), 0) * item.priceCzk;
      if (unpaid > 0) {
        const row = unpaidByTable.get(order.table.id) ?? { table: table.code, totalCzk: 0 };
        row.totalCzk += unpaid;
        unpaidByTable.set(order.table.id, row);
      }
    }
  }

  const items = Array.from(itemsById.values()).sort(
    (a, b) => SECTION_ORDER.indexOf(a.station) - SECTION_ORDER.indexOf(b.station) || b.qty - a.qty || a.name.localeCompare(b.name)
  );

  const stations = SECTION_ORDER.map((station) => {
    const lines = items.filter((item) => item.station === station);
    const own = tickets.filter((ticket) => ticket.station === station);
    return {
      station,
      itemsQty: lines.reduce((sum, item) => sum + item.qty, 0),
      totalCzk: lines.reduce((sum, item) => sum + item.totalCzk, 0),
      tickets: own.length,
      // Seconds from "sent" to accepted / ready / handed to the guest. Since
      // «Готово» puts it on its way, ready and served are the same moment;
      // shifts before that kept them apart.
      // Only where «Принять» exists (the kitchen): at the bar and the hookahs
      // a ticket is taken the moment it comes.
      avgAcceptSec: needsAccept(station) ? average(own.map((t) => secondsBetween(t.createdAt, t.acceptedAt))) : null,
      avgReadySec: average(own.map((t) => secondsBetween(t.createdAt, t.readyAt))),
      avgServedSec: average(own.map((t) => secondsBetween(t.createdAt, t.servedAt))),
      // Still being made at the end (READY of older shifts was made — it only
      // waited for «Выдано»).
      notFinished: own.filter((t) => t.status === "NEW" || t.status === "ACCEPTED").length,
    };
  }).filter((row) => row.tickets > 0 || row.itemsQty > 0);

  const unpaidTables = Array.from(unpaidByTable.values()).sort((a, b) => b.totalCzk - a.totalCzk);

  return {
    shift: {
      id: shift.id,
      status: shift.status,
      venueSlug: shift.venue.slug,
      venueName: venueNameBySlug(shift.venue.slug),
      venueShortName: venueShortNameBySlug(shift.venue.slug),
      openedAt: shift.openedAt,
      closedAt: shift.status === "OPEN" ? null : until,
      openedBy: shift.openedByManager?.username ?? null,
      closedBy: shift.closedByManager?.username ?? null,
    },
    money: {
      payments: confirmations.length,
      card: byMethod.CARD,
      cash: byMethod.CASH,
      revenueCzk,
      tipsCzk,
      totalCollectedCzk: revenueCzk + tipsCzk,
      billTotalCzk,
      cashbackCzk,
    },
    orders: {
      count: orders.length,
      tickets: tickets.length,
      itemsQty,
      orderedCzk,
      unpaidCzk: unpaidTables.reduce((sum, row) => sum + row.totalCzk, 0),
      unpaidTables,
      stations,
    },
    items,
    cancellations: {
      count: cancellations.length,
      totalCzk: cancellations.reduce((sum, c) => sum + c.qty * c.priceCzk, 0),
      list: cancellations.map((c) => ({
        id: c.id,
        at: c.createdAt,
        table: toPublicTable(c.table).code,
        name: c.name,
        qty: c.qty,
        totalCzk: c.qty * c.priceCzk,
        reason: c.reason,
        by: c.cancelledBy.username,
      })),
    },
    // Journal: who attached which guest to which table, and the cashback it brought.
    attachedGuests: attached.map((row) => ({
      at: row.boundAt,
      table: toPublicTable(row.table).code,
      guest: row.user?.name?.trim() || "Гость с аккаунтом",
      card: row.user?.cardNumber ? row.user.cardNumber.slice(-4) : null,
      by: (row.boundById && attachedBy.get(row.boundById)) || "—",
      paidCzk: row.payments.reduce((sum, p) => sum + (p.confirmation?.amountCzk ?? 0), 0),
      cashbackCzk: row.payments.reduce((sum, p) => sum + (p.confirmation?.loyaltyTxn?.cashbackCzk ?? 0), 0),
    })),
    payments: confirmations.map((c) => ({
      id: c.id,
      at: c.createdAt,
      table: toPublicTable(c.paymentRequest.table).code,
      method: c.method,
      billTotalCzk: c.billTotalCzk,
      cashbackCzk: c.loyaltyAppliedCzk,
      amountCzk: c.amountCzk,
      tipCzk: c.tipCzk,
      by: c.staff.username,
      guest: c.user?.name ?? null,
    })),
  };
}

/** One line per shift for the lists (manager: own venue, admin: any). */
export async function listShiftSummaries(venueIds: number[], limit: number) {
  const shifts = await prisma.shift.findMany({
    where: { venueId: { in: venueIds } },
    orderBy: { openedAt: "desc" },
    take: limit,
    select: { id: true, venueId: true, status: true, openedAt: true, closedAt: true, venue: { select: { slug: true } } },
  });
  if (shifts.length === 0) return [];

  // The payments of all the listed shifts in one read (only what falls in
  // their windows — the same window as the report, see shiftEnd), then
  // summed per shift.
  const now = new Date();
  const windows = shifts.map((shift) => ({ shift, from: shift.openedAt, until: shiftEnd(shift, now) }));
  const payments = await prisma.paymentConfirmation.findMany({
    where: {
      OR: windows.map(({ shift, from, until }) => ({ venueId: shift.venueId, createdAt: { gte: from, lte: until } })),
    },
    select: { venueId: true, createdAt: true, method: true, amountCzk: true, tipCzk: true },
  });

  return windows.map(({ shift, from, until }) => {
    const sums: Record<PaymentMethod, number> = { CARD: 0, CASH: 0 };
    for (const payment of payments) {
      if (payment.venueId !== shift.venueId || payment.createdAt < from || payment.createdAt > until) continue;
      sums[payment.method] += payment.amountCzk + payment.tipCzk;
    }
    return {
      id: shift.id,
      status: shift.status,
      venueShortName: venueShortNameBySlug(shift.venue.slug),
      openedAt: shift.openedAt,
      closedAt: shift.status === "OPEN" ? null : until,
      cardCzk: sums.CARD,
      cashCzk: sums.CASH,
      totalCzk: sums.CARD + sums.CASH,
    };
  });
}
