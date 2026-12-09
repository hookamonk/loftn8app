import type { MenuSection, OrderStatus, Prisma, StaffRole, TicketStatus } from "@prisma/client";
import { prisma } from "../../db/prisma";
import { env } from "../../config/env";
import { publicVenueSlug } from "../../config/venues";
import { HttpError } from "../../utils/httpError";
import { portionOf } from "../../utils/portion";
import { emitGuestEvent } from "../guest/guestEvents";
import { notifyGuestsOrderItemCancelled, notifyGuestsOrderStatus } from "../guest/guestPush.service";
import { paidQtyByOrderItemId, parsePaymentItemsJson } from "../payments/paymentAllocation";
import { emitStaffEvent, type StaffEventKind } from "./staffEvents";
import { pushToVenueRoles, type PushPayload } from "./push.service";
import {
  ACCEPT_SECTIONS,
  SECTION_LABEL,
  canCancelItems,
  canPrepare,
  carryRolesFor,
  isStationRole,
  needsAccept,
  prepareRolesFor,
  ticketSectionsForRole,
} from "./roles";
import { toPublicTable } from "./tableView";

/**
 * Station tickets: every order a waiter or hookah master sends is split into
 * one ticket per station (kitchen / bar / hookah). The hookah tickets go to the
 * bar tablet, on their own half of the screen.
 *
 *   kitchen:         NEW ──«Принять»──▶ ACCEPTED ──«Готово»──▶ SERVED
 *   bar, hookahs:    NEW ──«Готово»──▶ SERVED   (no «Принять», see needsAccept)
 *
 * The station accepts and finishes it; «Готово» puts it on its way to the
 * table — the waiter is alerted and carries it out, nobody marks «Выдано». A
 * hookah is carried out by whoever made it, so nobody is alerted for it.
 *
 * «По готовности» (the waiter's choice when sending 2+ dishes): the kitchen
 * marks each dish ready on its own and the waiter hears about each batch; the
 * ticket is SERVED once every dish is ready. A NEW kitchen ticket re-alerts its
 * station every few minutes until someone accepts it. Order.status is derived from the
 * tickets, so the guest side (feed, "you can pay now") follows by itself.
 *
 * Every change of a ticket's status runs under its order's row lock (taken
 * after the table's, like every bill writer): a station tap, a cancel and a
 * move of the same lines never interleave.
 */

type Tx = Prisma.TransactionClient;

const SECTION_ORDER: MenuSection[] = ["DISHES", "DRINKS", "HOOKAH"];
const COOKING: TicketStatus[] = ["NEW", "ACCEPTED"];
// A finished card stays on screen this long: a cancelled one (crossed out) on
// the station, so it never just vanishes from under the cook; a ready one under
// the waiter's «Готово · несите», so a missed alert can still be seen.
const DONE_VISIBLE_MS = 10 * 60_000;
// «История» on a station: everything it got this shift (a busy night stays far below).
const HISTORY_LIMIT = 500;

const READY_TITLE: Record<MenuSection, string> = {
  DISHES: "Еда готова",
  DRINKS: "Напитки готовы",
  HOOKAH: "Кальян готов",
};

/* ------------------------------------------------------------------------ */
/* Order status                                                             */
/* ------------------------------------------------------------------------ */

/**
 * Made and on its way. READY only exists from before «Готово» meant served
 * (migration 20261208130000 turns it into SERVED); until then it counts the
 * same, so it never holds a bill back.
 */
const DONE: TicketStatus[] = ["SERVED", "READY"];

/**
 * Null = the order only has lines from before station tickets; leave it be.
 * Being made («Preparing» for the guests) = the kitchen took it, or anything
 * went to the bar / the hookahs (no «Принять» there: made right away).
 */
function deriveOrderStatus(
  tickets: Array<{ status: TicketStatus; station: MenuSection }>,
  itemCount: number
): OrderStatus | null {
  if (itemCount <= 0) return "CANCELLED";
  const live = tickets.filter((ticket) => ticket.status !== "CANCELLED");
  if (live.length === 0) return null;
  if (live.every((ticket) => DONE.includes(ticket.status))) return "DELIVERED";
  if (live.some((ticket) => ticket.status !== "NEW" || !needsAccept(ticket.station))) return "IN_PROGRESS";
  return "NEW";
}

type OrderStatusChange = {
  orderId: string;
  tableId: number;
  before: OrderStatus;
  after: OrderStatus;
  changed: boolean;
};

/**
 * Re-derive Order.status under a row lock, so two stations finishing the same
 * order at the same moment can never leave it on a stale status.
 */
export async function refreshOrderStatus(tx: Tx, orderId: string): Promise<OrderStatusChange | null> {
  await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${orderId} FOR UPDATE`;

  const order = await tx.order.findUnique({
    where: { id: orderId },
    select: {
      id: true,
      tableId: true,
      status: true,
      _count: { select: { items: true } },
      tickets: { select: { status: true, station: true } },
    },
  });
  if (!order) return null;

  const next = deriveOrderStatus(order.tickets, order._count.items);
  if (!next || next === order.status) {
    return { orderId, tableId: order.tableId, before: order.status, after: order.status, changed: false };
  }

  await tx.order.update({ where: { id: orderId }, data: { status: next } });
  return { orderId, tableId: order.tableId, before: order.status, after: next, changed: true };
}

/** Feed refresh + lock-screen push for the guests at the table. */
export function announceOrderStatus(change: OrderStatusChange | null, opts?: { push?: boolean }) {
  if (!change?.changed) return;
  emitGuestEvent(change.tableId, "order-status");
  if (opts?.push === false) return;
  void notifyGuestsOrderStatus(change.orderId, change.after).catch((e) => {
    console.warn("guest push notifyGuestsOrderStatus failed", e);
  });
}

/* ------------------------------------------------------------------------ */
/* Creating tickets                                                         */
/* ------------------------------------------------------------------------ */

type TicketLine = {
  menuItemId: number;
  qty: number;
  comment?: string | null;
  priceCzk: number;
  section: MenuSection;
  /** A sushi set: the sushi picked for it — 0 Kč lines on the same ticket. */
  picks?: Array<{ menuItemId: number; qty: number; comment?: string | null }>;
};

/**
 * Creates the order lines of one send, grouped into one ticket per station.
 * Runs inside the caller's transaction. Returns the new ticket ids.
 */
export async function createStationTickets(
  tx: Tx,
  params: {
    venueId: number;
    tableId: number;
    orderId: string;
    shiftId: string;
    staffId: string;
    lines: TicketLine[];
    /** «По готовности»: the kitchen marks each dish ready on its own. */
    serveMode?: "readiness" | "together";
    /** The waiter's comment to the whole order: on top of every card of this send. */
    comment?: string | null;
  }
) {
  const comment = params.comment?.trim() || null;
  const ticketIds: string[] = [];
  // One send = one moment: its kitchen, bar and hookah tickets share it, so the
  // history shows them as one order.
  const sentAt = new Date();

  for (const station of SECTION_ORDER) {
    const lines = params.lines.filter((line) => line.section === station);
    if (lines.length === 0) continue;

    // "Дозаказ" = this station already got something from the table during
    // the current visit (an earlier party that has left doesn't count).
    const earlier = await tx.stationTicket.count({
      where: {
        tableId: params.tableId,
        shiftId: params.shiftId,
        station,
        status: { not: "CANCELLED" },
        order: { session: { endedAt: null } },
      },
    });

    const ticket = await tx.stationTicket.create({
      data: {
        venueId: params.venueId,
        tableId: params.tableId,
        orderId: params.orderId,
        shiftId: params.shiftId,
        station,
        isAddon: earlier > 0,
        createdById: params.staffId,
        createdAt: sentAt,
        // Only the kitchen, and only for two dishes or more (a set with its
        // picks is one dish).
        byReadiness: station === "DISHES" && params.serveMode === "readiness" && lines.length >= 2,
        comment,
      },
      select: { id: true },
    });

    // One by one, in the order sent: a set's picks need its id.
    for (const line of lines) {
      const item = await tx.orderItem.create({
        data: {
          orderId: params.orderId,
          ticketId: ticket.id,
          menuItemId: line.menuItemId,
          qty: line.qty,
          comment: line.comment?.trim() || null,
          priceCzk: line.priceCzk,
        },
        select: { id: true },
      });
      if (line.picks?.length) {
        await tx.orderItem.createMany({
          data: line.picks.map((pick) => ({
            orderId: params.orderId,
            ticketId: ticket.id,
            menuItemId: pick.menuItemId,
            qty: pick.qty,
            comment: pick.comment?.trim() || null,
            priceCzk: 0,
            parentItemId: item.id,
          })),
        });
      }
    }

    ticketIds.push(ticket.id);
  }

  return ticketIds;
}

/* ------------------------------------------------------------------------ */
/* Reading tickets                                                          */
/* ------------------------------------------------------------------------ */

const ticketSelect = {
  id: true,
  venueId: true,
  orderId: true,
  station: true,
  status: true,
  isAddon: true,
  createdAt: true,
  acceptedAt: true,
  readyAt: true,
  servedAt: true,
  cancelledAt: true,
  etaAt: true,
  etaMinutes: true,
  byReadiness: true,
  comment: true,
  table: { select: { id: true, code: true, label: true } },
  venue: { select: { slug: true } },
  items: {
    orderBy: { id: "asc" },
    select: {
      id: true,
      orderId: true,
      qty: true,
      comment: true,
      priceCzk: true,
      readyAt: true,
      servedAt: true,
      parentItemId: true,
      menuItem: { select: { id: true, name: true, nameCs: true, description: true } },
    },
  },
  cancellations: {
    // One «Удалить» writes its lines at the same moment: the id keeps them in order.
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: {
      id: true,
      name: true,
      qty: true,
      comment: true,
      reason: true,
      createdAt: true,
      menuItem: { select: { nameCs: true, description: true } },
    },
  },
} satisfies Prisma.StationTicketSelect;

type TicketRow = Prisma.StationTicketGetPayload<{ select: typeof ticketSelect }>;

function toTicketView(ticket: TicketRow) {
  return {
    id: ticket.id,
    orderId: ticket.orderId,
    station: ticket.station,
    // READY is from before «Готово» meant served (see DONE): shown as done.
    status: ticket.status === "READY" ? ("SERVED" as const) : ticket.status,
    isAddon: ticket.isAddon,
    createdAt: ticket.createdAt,
    acceptedAt: ticket.acceptedAt,
    readyAt: ticket.readyAt,
    servedAt: ticket.servedAt,
    cancelledAt: ticket.cancelledAt,
    // Set only in busy hours, when the station said how long it will take.
    etaAt: ticket.etaAt,
    etaMinutes: ticket.etaMinutes,
    byReadiness: ticket.byReadiness,
    // The waiter's comment to the whole order.
    comment: ticket.comment,
    table: toPublicTable(ticket.table),
    items: ticket.items.map((item) => ({
      id: item.id,
      orderId: item.orderId,
      menuItemId: item.menuItem.id,
      name: item.menuItem.name,
      // The kitchen reads the menu in Czech.
      nameCs: item.menuItem.nameCs,
      // «0,04L» / «1L»: the bar must see a shot from a bottle.
      portion: portionOf(item.menuItem.description),
      qty: item.qty,
      comment: item.comment,
      priceCzk: item.priceCzk,
      // «По готовности»: this dish is ready / was carried out.
      readyAt: item.readyAt,
      servedAt: item.servedAt,
      // A sushi set's pick («+ PHILLY MAKI» under the set).
      parentItemId: item.parentItemId,
    })),
    cancellations: ticket.cancellations.map(({ menuItem, ...line }) => ({
      ...line,
      nameCs: menuItem.nameCs,
      portion: portionOf(menuItem.description),
    })),
  };
}

/** Since when a ready / cancelled ticket still counts as "just now" (see DONE_VISIBLE_MS). */
export const doneVisibleSince = (now = Date.now()) => new Date(now - DONE_VISIBLE_MS);

/**
 * Just ready: a whole ticket, or a batch of dishes on a «по готовности» one.
 * Also for a table already paid and closed (TAKE AWAY, paid up front): the
 * food still has to reach the guest.
 */
export const justReady = (since: Date) =>
  ({
    OR: [
      { status: "SERVED", servedAt: { gte: since } },
      { byReadiness: true, status: "ACCEPTED", items: { some: { readyAt: { gte: since } } } },
    ],
  }) satisfies Prisma.StationTicketWhereInput;

/** The stations whose ready tickets this role carries out (the manager sees them too). */
function carriedSections(role: StaffRole) {
  return ticketSectionsForRole(role).filter((section) => {
    const carriers = carryRolesFor(section);
    return carriers.includes(role) || (role === "MANAGER" && carriers.length > 0);
  });
}

/**
 * `readySince`: the waiter's «Готово · несите» lists what became ready from
 * that moment on (a «по готовности» ticket: only those dishes).
 * `served`: what old cached phones still ask for («Выданные за смену»): the
 * finished tickets of the history.
 */
export async function listTickets(params: {
  venueId: number;
  shiftId: string;
  role: StaffRole;
  view: "active" | "history" | "served";
}) {
  const sections = ticketSectionsForRole(params.role);
  const scope = { venueId: params.venueId, shiftId: params.shiftId, station: { in: sections } };
  const readySince = doneVisibleSince();

  // «История»: every ticket of the shift, newest first, whatever became of it.
  if (params.view !== "active") {
    const rows = await prisma.stationTicket.findMany({
      where: params.view === "served" ? { ...scope, status: { in: DONE } } : scope,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: HISTORY_LIMIT,
      select: ticketSelect,
    });
    return { tickets: rows.map(toTicketView), readySince };
  }

  // Whoever prepares tickets also sees the ones the manager just cancelled —
  // the ones its station was alerted about (see cancelOrderLines): still being
  // made, or made at most DONE_VISIBLE_MS before the cancel. Food carried out
  // long ago and only taken off the bill now is no news to the cook.
  const showCancelled = isStationRole(params.role) || params.role === "HOOKAH";
  const carried = carriedSections(params.role);
  const rows = await prisma.stationTicket.findMany({
    where: {
      ...scope,
      OR: [
        { status: { in: COOKING } },
        ...(carried.length
          ? [{ station: { in: carried }, status: "SERVED" as const, servedAt: { gte: readySince } }]
          : []),
        ...(showCancelled ? [{ status: "CANCELLED" as const, cancelledAt: { gte: readySince } }] : []),
      ],
    },
    orderBy: { createdAt: "asc" },
    select: ticketSelect,
  });
  const shown = rows.filter(
    (ticket) =>
      ticket.status !== "CANCELLED" ||
      !ticket.servedAt ||
      !ticket.cancelledAt ||
      ticket.cancelledAt.getTime() - ticket.servedAt.getTime() <= DONE_VISIBLE_MS
  );
  return { tickets: shown.map(toTicketView), readySince };
}

/**
 * New tickets for the «Заказы» badge. The kitchen and the manager: what waits
 * for «Принять» (only the kitchen has it). The hookah master's phone: his new
 * hookahs, until «Готово» — the number still his to make (an old cached
 * tablet may still have taken one with «Принять»: it is not made yet either).
 */
export async function ticketsToAccept(venueId: number, shiftId: string, role: StaffRole) {
  const prepare = ticketSectionsForRole(role).filter(
    (section) => canPrepare(role, section) && (role !== "MANAGER" || needsAccept(section))
  );
  if (prepare.length === 0) return 0;
  const withAccept = prepare.filter(needsAccept);
  const withoutAccept = prepare.filter((section) => !needsAccept(section));
  return prisma.stationTicket.count({
    where: {
      venueId,
      shiftId,
      OR: [
        ...(withAccept.length ? [{ station: { in: withAccept }, status: "NEW" as const }] : []),
        ...(withoutAccept.length ? [{ station: { in: withoutAccept }, status: { in: COOKING } }] : []),
      ],
    },
  });
}

/* ------------------------------------------------------------------------ */
/* Moving tickets                                                           */
/* ------------------------------------------------------------------------ */

export type TicketAction = "accept" | "ready";

const FROM: Record<TicketAction, TicketStatus[]> = {
  accept: ["NEW"],
  ready: COOKING,
};

/** Who taps a station button, on which ticket. */
type TicketActor = {
  ticketId: string;
  venueId: number;
  /** The open shift: a ticket of a closed one (a screen not refreshed yet) is not found. */
  shiftId: string;
  staffId: string;
  role: StaffRole;
  /** The device that pressed the button: no alert about it there. */
  deviceId?: string | null;
};

/** What a tap did: `changed` false — a double tap or a second tablet, nothing is sent twice. */
type TapOutcome =
  | { changed: false; status: TicketStatus }
  | { changed: true; status: TicketStatus; change: OrderStatusChange | null };

const lockedTicketSelect = {
  id: true,
  orderId: true,
  station: true,
  status: true,
  byReadiness: true,
  acceptedAt: true,
} satisfies Prisma.StationTicketSelect;

type LockedTicket = Prisma.StationTicketGetPayload<{ select: typeof lockedTicketSelect }>;

/**
 * The ticket read under its order's row lock. «Перенести» re-points a ticket
 * to the other table's order while it holds the old order's lock: when the
 * wait is over the ticket may be on another order — that one is locked too,
 * so the status is refreshed on the order the ticket is really on.
 */
async function lockTicketOrder(tx: Tx, ticketId: string, orderId: string): Promise<LockedTicket> {
  for (let round = 0; round < 3; round += 1) {
    await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${orderId} FOR UPDATE`;
    const ticket = await tx.stationTicket.findUnique({ where: { id: ticketId }, select: lockedTicketSelect });
    if (!ticket) throw new HttpError(404, "TICKET_NOT_FOUND", "Заказ не найден");
    if (ticket.orderId === orderId) return ticket;
    orderId = ticket.orderId;
  }
  throw new HttpError(409, "TICKET_MOVED", "Заказ только что перенесли — обновите экран");
}

/** A station button: the ticket must be this venue's, of the open shift, and the caller's to make. */
async function lockTicketForTap(tx: Tx, actor: TicketActor) {
  const head = await tx.stationTicket.findUnique({
    where: { id: actor.ticketId },
    select: { venueId: true, shiftId: true, station: true, orderId: true },
  });
  if (!head || head.venueId !== actor.venueId || head.shiftId !== actor.shiftId) {
    throw new HttpError(404, "TICKET_NOT_FOUND", "Заказ не найден");
  }
  if (!canPrepare(actor.role, head.station)) throw new HttpError(403, "FORBIDDEN", "Это не ваш заказ");
  return lockTicketOrder(tx, actor.ticketId, head.orderId);
}

export async function moveTicket(params: TicketActor & { action: TicketAction }) {
  const { action, staffId } = params;
  const now = new Date();
  const target: TicketStatus = action === "accept" ? "ACCEPTED" : "SERVED";

  const outcome = await prisma.$transaction(async (tx) => {
    const ticket = await lockTicketForTap(tx, params);

    // «По готовности»: «Всё готово» marks every dish still cooking.
    if (ticket.byReadiness && action === "ready") {
      return { byDish: true as const, tap: await markLinesReadyLocked(tx, ticket, staffId, now) };
    }
    if (ticket.status === "CANCELLED") throw new HttpError(409, "TICKET_CANCELLED", "Заказ отменён менеджером");
    if (!FROM[action].includes(ticket.status)) {
      return { byDish: false as const, tap: { changed: false, status: ticket.status } satisfies TapOutcome };
    }

    // «Готово»: made and on its way to the table; straight from NEW it also
    // counts as accepted.
    await tx.stationTicket.update({
      where: { id: ticket.id },
      data:
        action === "accept"
          ? { status: target, acceptedAt: now, acceptedById: staffId }
          : {
              status: target,
              readyAt: now,
              readyById: staffId,
              servedAt: now,
              servedById: staffId,
              ...(ticket.acceptedAt ? {} : { acceptedAt: now, acceptedById: staffId }),
            },
    });
    const change = await refreshOrderStatus(tx, ticket.orderId);
    return { byDish: false as const, tap: { changed: true, status: target, change } satisfies TapOutcome };
  });

  if (outcome.byDish) return afterLinesReady(outcome.tap, params, now);
  const { tap } = outcome;
  if (!tap.changed) return { changed: false, status: tap.status };

  announceOrderStatus(tap.change);
  emitStaffEvent(params.venueId, { kind: "DATA_CHANGED" });

  if (action === "ready") {
    void notifyTicketReady(params.ticketId, { exceptDevice: params.deviceId }).catch((e) =>
      console.warn("push notifyTicketReady failed", e)
    );
  }

  return { changed: true, status: target };
}

/* ------------------------------------------------------------------------ */
/* «По готовности»: dish by dish                                            */
/* ------------------------------------------------------------------------ */

/**
 * After dishes were marked, cancelled or moved: a «по готовности» ticket whose
 * every dish is ready is done — on its way to the table (SERVED). Done at the
 * moment its last dish was ready: a cancel or a move that only finishes the
 * paperwork does not make long-carried food look just made. True: finished now.
 */
export async function settleReadinessTicket(tx: Tx, ticketId: string, staffId: string) {
  const ticket = await tx.stationTicket.findUnique({
    where: { id: ticketId },
    select: { byReadiness: true, status: true, acceptedAt: true },
  });
  if (!ticket?.byReadiness || !COOKING.includes(ticket.status)) return false;
  const items = await tx.orderItem.findMany({ where: { ticketId }, select: { readyAt: true } });
  if (items.length === 0 || items.some((item) => !item.readyAt)) return false;
  const doneAt = new Date(Math.max(...items.map((item) => item.readyAt!.getTime())));
  const settled = await tx.stationTicket.updateMany({
    where: { id: ticketId, status: { in: COOKING } },
    data: {
      status: "SERVED",
      readyAt: doneAt,
      readyById: staffId,
      servedAt: doneAt,
      servedById: staffId,
      ...(ticket.acceptedAt ? {} : { acceptedAt: doneAt, acceptedById: staffId }),
    },
  });
  return settled.count > 0;
}

/**
 * Marks dishes of a «по готовности» ticket ready; none given — every dish
 * still cooking («Всё готово»). Runs under the order's lock: two dishes marked
 * at the same moment run one after the other and the second sees the first,
 * so the ticket is finished exactly once — never left hanging.
 */
async function markLinesReadyLocked(
  tx: Tx,
  ticket: LockedTicket,
  staffId: string,
  now: Date,
  itemIds?: string[]
): Promise<TapOutcome> {
  if (!ticket.byReadiness) throw new HttpError(409, "NOT_BY_READINESS", "Этот заказ отдаётся целиком");
  if (ticket.status === "CANCELLED") throw new HttpError(409, "TICKET_CANCELLED", "Заказ отменён менеджером");
  if (!COOKING.includes(ticket.status)) return { changed: false, status: ticket.status };

  // A sushi set is one dish: its picks are ready with it (a pick stands for
  // its whole set).
  let chosen: Prisma.OrderItemWhereInput = {};
  if (itemIds) {
    const rows = await tx.orderItem.findMany({
      where: { ticketId: ticket.id, id: { in: itemIds } },
      select: { id: true, parentItemId: true },
    });
    const heads = Array.from(new Set(rows.map((row) => row.parentItemId ?? row.id)));
    chosen = { OR: [{ id: { in: heads } }, { parentItemId: { in: heads } }] };
  }
  // Ready is on its way: nobody marks «Выдано».
  const marked = await tx.orderItem.updateMany({
    where: { ticketId: ticket.id, readyAt: null, ...chosen },
    data: { readyAt: now, servedAt: now },
  });
  // A dish marked on a new ticket also takes it.
  if (marked.count > 0 && ticket.status === "NEW") {
    await tx.stationTicket.update({
      where: { id: ticket.id },
      data: { status: "ACCEPTED", acceptedAt: now, acceptedById: staffId },
    });
  }
  // Even with nothing new marked: «Всё готово» on a ticket whose every dish
  // is already ready finishes it.
  const finished = await settleReadinessTicket(tx, ticket.id, staffId);
  if (marked.count === 0 && !finished) return { changed: false, status: ticket.status };
  const change = await refreshOrderStatus(tx, ticket.orderId);
  return { changed: true, status: finished ? "SERVED" : "ACCEPTED", change };
}

/** The waiters hear what is ready (one tap = one alert). */
function afterLinesReady(tap: TapOutcome, actor: TicketActor, now: Date) {
  if (!tap.changed) return { changed: false, status: tap.status };
  announceOrderStatus(tap.change);
  emitStaffEvent(actor.venueId, { kind: "DATA_CHANGED" });
  void notifyLinesReady(actor.ticketId, now, { exceptDevice: actor.deviceId }).catch((e) =>
    console.warn("push notifyLinesReady failed", e)
  );
  return { changed: true, status: tap.status };
}

/** Kitchen: «Готово» on one dish (or «Всё готово»). */
export async function markLinesReady(params: TicketActor & { itemIds?: string[] }) {
  const now = new Date();
  const tap = await prisma.$transaction(async (tx) =>
    markLinesReadyLocked(tx, await lockTicketForTap(tx, params), params.staffId, now, params.itemIds)
  );
  return afterLinesReady(tap, params, now);
}

/* ------------------------------------------------------------------------ */
/* Cancelling lines (manager only)                                          */
/* ------------------------------------------------------------------------ */

/** What is already paid at the table this shift, and what is on a bill waiting for payment. */
export async function billedAtTable(db: Tx, tableId: number, shiftId: string) {
  const payments = await db.paymentRequest.findMany({
    where: { tableId, status: { in: ["CONFIRMED", "PENDING"] }, session: { shiftId } },
    select: { status: true, itemsJson: true, confirmation: { select: { itemsJson: true } } },
  });
  const paid = paidQtyByOrderItemId(payments);
  const onPendingBill = new Set(
    payments
      .filter((payment) => payment.status === "PENDING")
      .flatMap((payment) => parsePaymentItemsJson(payment.itemsJson).map((line) => line.orderItemId))
  );
  return { paid, onPendingBill };
}

type CancelCtx = { venueId: number; shiftId: string; staffId: string; role: StaffRole; deviceId?: string | null };

/**
 * Takes lines (or part of them; no qty — the whole line) off one table's
 * orders: all of them or none. Under the locks every bill writer takes (the
 * table, then its orders), so a bill confirmed or issued a moment ago is seen:
 * never a line the guest has already paid for, or one on a bill being paid
 * right now (the bill holds a snapshot of it). The guests hear it once per
 * order, each station once per ticket.
 */
export async function cancelOrderLines(
  ctx: CancelCtx,
  tableId: number,
  lines: Array<{ orderId: string; orderItemId: string; qty?: number }>,
  reason?: string | null
) {
  if (!canCancelItems(ctx.role)) {
    throw new HttpError(403, "FORBIDDEN", "Отменить позицию может только менеджер");
  }
  const note = reason?.trim() || null;
  // Sorted: two cancels on the same orders can't deadlock each other.
  const orderIds = Array.from(new Set(lines.map((line) => line.orderId))).sort();

  const result = await prisma.$transaction(
    async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Table" WHERE id = ${tableId} FOR NO KEY UPDATE`;
      for (const orderId of orderIds) await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${orderId} FOR UPDATE`;

      // Read under the locks: what is cut is exactly what is there now, and
      // what the station / the waiter hold in hand is decided from it too.
      const rows = await tx.orderItem.findMany({
        where: { id: { in: lines.map((line) => line.orderItemId) } },
        select: {
          id: true,
          orderId: true,
          qty: true,
          comment: true,
          priceCzk: true,
          menuItemId: true,
          ticketId: true,
          readyAt: true,
          menuItem: { select: { name: true, nameCs: true, description: true } },
          order: { select: { tableId: true } },
          ticket: { select: { status: true, servedAt: true } },
        },
      });
      const byId = new Map(rows.map((row) => [row.id, row]));
      const billed = await billedAtTable(tx, tableId, ctx.shiftId);

      const cut = lines.map((line) => {
        const item = byId.get(line.orderItemId);
        // Still the same line of the same table (not moved away or removed meanwhile).
        if (!item || item.orderId !== line.orderId || item.order.tableId !== tableId) {
          throw new HttpError(404, "ITEM_NOT_FOUND", "Позиция изменилась — обновите стол");
        }
        if ((billed.paid.get(item.id) ?? 0) > 0) {
          throw new HttpError(409, "ITEM_ALREADY_PAID", "Позиция уже оплачена");
        }
        if (billed.onPendingBill.has(item.id)) {
          throw new HttpError(409, "ITEM_ON_PENDING_BILL", "Позиция в выставленном счёте — сначала отмените счёт");
        }
        return { item, qty: Math.min(Math.max(1, line.qty ?? item.qty), item.qty) };
      });

      await tx.orderItemCancellation.createMany({
        data: cut.map(({ item, qty }) => ({
          venueId: ctx.venueId,
          tableId,
          orderId: item.orderId,
          ticketId: item.ticketId,
          menuItemId: item.menuItemId,
          name: item.menuItem.name,
          qty,
          priceCzk: item.priceCzk,
          comment: item.comment,
          reason: note,
          cancelledById: ctx.staffId,
        })),
      });

      const whole = cut.filter(({ item, qty }) => qty >= item.qty).map(({ item }) => item.id);
      if (whole.length) {
        // A sushi set goes with the sushi picked for it.
        await tx.orderItem.deleteMany({ where: { parentItemId: { in: whole } } });
        await tx.orderItem.deleteMany({ where: { id: { in: whole } } });
      }
      for (const { item, qty } of cut) {
        if (qty < item.qty) await tx.orderItem.update({ where: { id: item.id }, data: { qty: item.qty - qty } });
      }

      // A ticket left without lines is cancelled; on a «по готовности» one
      // the dish taken off may have been the last one cooking.
      const cancelledAt = new Date();
      const emptied = new Set<string>();
      const ticketIds = new Set(cut.flatMap(({ item }) => (item.ticketId ? [item.ticketId] : [])));
      for (const ticketId of ticketIds) {
        const left = await tx.orderItem.count({ where: { ticketId } });
        if (left > 0) {
          await settleReadinessTicket(tx, ticketId, ctx.staffId);
          continue;
        }
        const closed = await tx.stationTicket.updateMany({
          where: { id: ticketId, status: { not: "CANCELLED" } },
          data: { status: "CANCELLED", cancelledAt },
        });
        if (closed.count > 0) emptied.add(ticketId);
      }

      const changes: OrderStatusChange[] = [];
      for (const orderId of orderIds) {
        const change = await refreshOrderStatus(tx, orderId);
        if (change) changes.push(change);
      }
      return { cut, emptied, changes };
    },
    { timeout: 15000, maxWait: 5000 }
  );

  const cancelledOrders = new Set(
    result.changes.filter((change) => change.after === "CANCELLED").map((change) => change.orderId)
  );

  emitGuestEvent(tableId, "order-item-cancelled");
  // The cancellation push below already tells the guests about a cancelled
  // order; any other status change (e.g. the rest is served → "you can pay")
  // is announced as usual.
  for (const change of result.changes) announceOrderStatus(change, { push: !cancelledOrders.has(change.orderId) });
  emitStaffEvent(ctx.venueId, { kind: "DATA_CHANGED" });

  for (const orderId of orderIds) {
    const count = result.cut.filter(({ item }) => item.orderId === orderId).length;
    void notifyGuestsOrderItemCancelled(orderId, cancelledOrders.has(orderId), count).catch((e) => {
      console.warn("guest push notifyGuestsOrderItemCancelled failed", e);
    });
  }

  // Whoever still has it in hand hears about it: the station while it is
  // being made, the waiter too while it was just made and may be on its way
  // (a whole ticket just finished, or a dish of a «по готовности» one).
  const justMade = (at: Date | null | undefined) => !!at && at >= doneVisibleSince();
  const byTicket = new Map<string, typeof result.cut>();
  for (const line of result.cut) {
    if (line.item.ticketId) byTicket.set(line.item.ticketId, [...(byTicket.get(line.item.ticketId) ?? []), line]);
  }
  for (const [ticketId, cut] of byTicket) {
    const before = cut[0].item.ticket;
    if (!before) continue;
    const onPass = (before.status === "SERVED" && justMade(before.servedAt)) || cut.some(({ item }) => justMade(item.readyAt));
    if (!COOKING.includes(before.status) && !onPass) continue;
    void notifyTicketCancelled({
      ticketId,
      onPass,
      lines: cut.map(({ item, qty }) => ({ qty, menuItem: item.menuItem })),
      reason: note,
      wholeTicket: result.emptied.has(ticketId),
      exceptDevice: ctx.deviceId,
    }).catch((e) => console.warn("push notifyTicketCancelled failed", e));
  }

  return { cut: result.cut, cancelledOrders };
}

/** One line (or part of it) off an order — the manager's «Отменить» on a ticket. */
export async function cancelOrderLine(params: CancelCtx & {
  orderId: string;
  orderItemId: string;
  qty?: number;
  reason?: string | null;
}) {
  if (!canCancelItems(params.role)) {
    throw new HttpError(403, "FORBIDDEN", "Отменить позицию может только менеджер");
  }

  const item = await prisma.orderItem.findUnique({
    where: { id: params.orderItemId },
    select: {
      id: true,
      orderId: true,
      parentItemId: true,
      order: {
        select: { status: true, tableId: true, table: { select: { venueId: true } }, session: { select: { shiftId: true } } },
      },
    },
  });

  // Only a line of this shift: the paid / on-a-bill checks are scoped to it.
  if (
    !item ||
    item.orderId !== params.orderId ||
    item.order.table.venueId !== params.venueId ||
    item.order.session?.shiftId !== params.shiftId
  ) {
    throw new HttpError(404, "ITEM_NOT_FOUND", "Позиция не найдена");
  }
  if (item.parentItemId) {
    throw new HttpError(409, "SET_PICK", "Суши из сета отменяются только вместе с сетом");
  }
  if (item.order.status === "CANCELLED") {
    throw new HttpError(409, "ORDER_CANCELLED", "Заказ уже отменён");
  }

  const { cut, cancelledOrders } = await cancelOrderLines(
    params,
    item.order.tableId,
    [{ orderId: params.orderId, orderItemId: item.id, qty: params.qty }],
    params.reason
  );
  return { orderCancelled: cancelledOrders.has(params.orderId), cancelledQty: cut[0].qty };
}

/* ------------------------------------------------------------------------ */
/* Ready time (busy hours)                                                  */
/* ------------------------------------------------------------------------ */

/** What a station may promise: 10, 15, … 40 minutes. */
export const ETA_MINUTES = [10, 15, 20, 25, 30, 35, 40] as const;

/**
 * In a rush the station says when the order will be ready; the waiter sees the
 * same countdown and can tell the guest. `null` clears it. Saying a time on a
 * new kitchen order also takes it (the reminders stop); the bar and the
 * hookahs have no «Принять», their ticket stays new until «Готово». Silent:
 * no alert anywhere, the screens just refresh.
 */
export async function setTicketEta(params: TicketActor & { minutes: number | null }) {
  if (params.minutes !== null && !(ETA_MINUTES as readonly number[]).includes(params.minutes)) {
    throw new HttpError(400, "INVALID_INPUT", "Время: от 10 до 40 минут");
  }

  const now = new Date();
  const eta =
    params.minutes === null
      ? { etaAt: null, etaMinutes: null }
      : { etaAt: new Date(now.getTime() + params.minutes * 60_000), etaMinutes: params.minutes };

  const { accepted, change } = await prisma.$transaction(async (tx) => {
    const ticket = await lockTicketForTap(tx, params);
    // Only while it is being made.
    if (!COOKING.includes(ticket.status)) {
      throw new HttpError(409, "TICKET_NOT_ACTIVE", "Заказ уже готов или отменён");
    }
    const takes = params.minutes !== null && ticket.status === "NEW" && needsAccept(ticket.station);
    await tx.stationTicket.update({
      where: { id: ticket.id },
      data: { ...eta, ...(takes ? { status: "ACCEPTED" as const, acceptedAt: now, acceptedById: params.staffId } : {}) },
    });
    return { accepted: takes, change: takes ? await refreshOrderStatus(tx, ticket.orderId) : null };
  });

  announceOrderStatus(change);
  emitStaffEvent(params.venueId, { kind: "DATA_CHANGED" });

  return { etaAt: eta.etaAt, etaMinutes: eta.etaMinutes, accepted };
}

/* ------------------------------------------------------------------------ */
/* Notifications                                                            */
/* ------------------------------------------------------------------------ */

function linesSummary(
  items: Array<{
    qty: number;
    parentItemId?: string | null;
    menuItem: { name: string; nameCs?: string | null; description?: string | null };
  }>,
  max = 140,
  czech = false
) {
  const text = items
    .map((item) => {
      const portion = portionOf(item.menuItem.description);
      // A sushi set's pick reads «+ PHILLY MAKI ×1» right after its set.
      return `${item.parentItemId ? "+ " : ""}${(czech && item.menuItem.nameCs) || item.menuItem.name}${portion ? ` ${portion}` : ""} ×${item.qty}`;
    })
    .join(", ");
  return text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;
}

/** Only the kitchen reads dish names in Czech; the bar and the hookah zone keep theirs. */
const czechForStation = (station: MenuSection) => station === "DISHES";

type TicketAlert = {
  venueId: number;
  roles: StaffRole[];
  payload: Omit<PushPayload, "url" | "kind"> & { kind: Extract<StaffEventKind, PushPayload["kind"]> };
  /** The device whose action caused the alert hears nothing about it. */
  exceptDevice?: string | null;
  /** Text for the station tablet when it differs (the kitchen reads Czech dish names). */
  stationBody?: string;
};

/** The live channel: instant on every open screen. Never waits for anything. */
function emitAlert({ venueId, roles, payload, exceptDevice }: TicketAlert) {
  const unique = Array.from(new Set(roles));
  emitStaffEvent(venueId, {
    kind: payload.kind,
    tableCode: payload.tableCode,
    tag: payload.tag,
    station: payload.station,
    roles: unique,
    exceptDevice,
  });
}

/** Web push (lock screen). Station tablets land on their station screen, everyone else on Orders. */
async function pushAlert({ venueId, roles, payload, exceptDevice, stationBody }: TicketAlert) {
  const unique = Array.from(new Set(roles));
  const stations = unique.filter(isStationRole);
  const floor = unique.filter((role) => !isStationRole(role));
  const opts = { exceptDevice };
  const stationPayload = { ...payload, url: "/staff/station", ...(stationBody ? { body: stationBody } : {}) };
  await Promise.all([
    stations.length ? pushToVenueRoles(venueId, stations, stationPayload, opts) : null,
    floor.length ? pushToVenueRoles(venueId, floor, { ...payload, url: "/staff/orders" }, opts) : null,
  ]);
}

/**
 * Same alert on both channels: SSE (instant while the screen is open) and web
 * push (lock screen). They share the tag, so an open screen beeps once.
 */
async function alertRoles(
  venueId: number,
  roles: StaffRole[],
  payload: TicketAlert["payload"],
  exceptDevice?: string | null,
  stationBody?: string
) {
  const alert = { venueId, roles, payload, exceptDevice, stationBody };
  emitAlert(alert);
  await pushAlert(alert);
}

async function loadTicketForAlert(ticketId: string) {
  return prisma.stationTicket.findUnique({ where: { id: ticketId }, select: ticketSelect });
}

/**
 * One order can go to the kitchen AND the bar: both screens are alerted at the
 * same moment (the bar never waits for the kitchen's pushes to be delivered),
 * then every push goes out in parallel.
 */
export async function notifyTicketsCreated(ticketIds: string[], opts?: { exceptDevice?: string | null }) {
  const tickets = await Promise.all(ticketIds.map((ticketId) => loadTicketForAlert(ticketId)));

  const alerts: TicketAlert[] = [];
  for (const ticket of tickets) {
    if (!ticket || ticket.status !== "NEW") continue;

    const tableCode = toPublicTable(ticket.table).code;
    alerts.push({
      venueId: ticket.venueId,
      roles: [...prepareRolesFor(ticket.station), "MANAGER"],
      exceptDevice: opts?.exceptDevice,
      stationBody: czechForStation(ticket.station)
        ? `Стол ${tableCode} · ${linesSummary(ticket.items, 140, true)}`
        : undefined,
      payload: {
        kind: "TICKET_NEW",
        title: `${ticket.isAddon ? "Дозаказ" : "Новый заказ"} · ${SECTION_LABEL[ticket.station]}`,
        body: `Стол ${tableCode} · ${linesSummary(ticket.items)}`,
        // New-order and reminder alerts share the tag: the reminder replaces the
        // notification on the lock screen instead of piling up a new one.
        tag: `ticket:${ticket.id}`,
        ts: Date.now(),
        tableCode,
        // The bar tablet plays the hookah sound for hookahs, the bar sound for drinks.
        station: ticket.station,
        venueId: ticket.venueId,
        venueSlug: publicVenueSlug(ticket.venue.slug),
        vibrate: [320, 140, 320, 140, 420],
      },
    });
  }

  alerts.forEach(emitAlert);
  await Promise.all(alerts.map(pushAlert));
}

/** «Готово»: whoever carries it out hears what to take to which table. */
async function notifyTicketReady(ticketId: string, opts?: { exceptDevice?: string | null }) {
  const ticket = await loadTicketForAlert(ticketId);
  const roles = ticket ? carryRolesFor(ticket.station) : [];
  if (!ticket || ticket.status !== "SERVED" || roles.length === 0) return;

  const tableCode = toPublicTable(ticket.table).code;
  await alertRoles(ticket.venueId, roles, {
    kind: "TICKET_READY",
    title: `${READY_TITLE[ticket.station]} · Стол ${tableCode}`,
    body: linesSummary(ticket.items),
    tag: `ticket_ready:${ticket.id}`,
    ts: Date.now(),
    tableCode,
    station: ticket.station,
    venueId: ticket.venueId,
    venueSlug: publicVenueSlug(ticket.venue.slug),
    vibrate: [200, 100, 200, 100, 400],
  }, opts?.exceptDevice);
}

/**
 * «По готовности»: the dishes marked ready at `readyAt` (one tap = one alert).
 * The tag carries that moment, so the summary's backup check names the same
 * alert and a missed one still beeps exactly once.
 */
async function notifyLinesReady(ticketId: string, readyAt: Date, opts?: { exceptDevice?: string | null }) {
  const ticket = await loadTicketForAlert(ticketId);
  const roles = ticket ? carryRolesFor(ticket.station) : [];
  if (!ticket || ticket.status === "CANCELLED" || roles.length === 0) return;

  const now = ticket.items.filter((item) => item.readyAt && item.readyAt.getTime() === readyAt.getTime());
  if (now.length === 0) return;
  // Dishes, not lines: a sushi set with its picks counts once.
  const dishes = ticket.items.filter((item) => !item.parentItemId);
  const ready = dishes.filter((item) => item.readyAt).length;
  const total = dishes.length;
  const tableCode = toPublicTable(ticket.table).code;
  await alertRoles(ticket.venueId, roles, {
    kind: "TICKET_READY",
    title: ready >= total ? `${READY_TITLE[ticket.station]} · Стол ${tableCode}` : `Готово ${ready} из ${total} · Стол ${tableCode}`,
    body: linesSummary(now),
    tag: readyTag(ticket.id, readyAt),
    ts: Date.now(),
    tableCode,
    station: ticket.station,
    venueId: ticket.venueId,
    venueSlug: publicVenueSlug(ticket.venue.slug),
    vibrate: [200, 100, 200, 100, 400],
  }, opts?.exceptDevice);
}

/** The "ready" alert of a «по готовности» batch (same on the live channel, push and summary). */
export const readyTag = (ticketId: string, readyAt: Date) => `ticket_ready:${ticketId}:${readyAt.getTime()}`;

async function notifyTicketCancelled(params: {
  ticketId: string;
  /** It was just made: the waiter may be carrying it out right now. */
  onPass: boolean;
  /** What was taken off this ticket (one «Удалить» = one alert). */
  lines: Array<{ qty: number; menuItem: { name: string; nameCs: string | null; description: string | null } }>;
  reason: string | null;
  wholeTicket: boolean;
  exceptDevice?: string | null;
}) {
  const ticket = await loadTicketForAlert(params.ticketId);
  if (!ticket) return;

  const roles = [...prepareRolesFor(ticket.station), ...(params.onPass ? carryRolesFor(ticket.station) : [])];
  const withReason = (text: string) => (params.reason ? `${text} · ${params.reason}` : text);

  const tableCode = toPublicTable(ticket.table).code;
  const what = params.wholeTicket ? "Заказ отменён" : params.lines.length > 1 ? "Отмена позиций" : "Отмена позиции";
  await alertRoles(ticket.venueId, roles, {
    kind: "TICKET_CANCELLED",
    title: `${what} · Стол ${tableCode}`,
    body: withReason(linesSummary(params.lines)),
    tag: `ticket_cancel:${ticket.id}:${Date.now()}`,
    ts: Date.now(),
    tableCode,
    station: ticket.station,
    venueId: ticket.venueId,
    venueSlug: publicVenueSlug(ticket.venue.slug),
    vibrate: [600, 200, 600],
  }, params.exceptDevice, czechForStation(ticket.station) ? withReason(linesSummary(params.lines, 140, true)) : undefined);
}

async function notifyTicketReminder(ticketId: string) {
  const ticket = await loadTicketForAlert(ticketId);
  if (!ticket || ticket.status !== "NEW") return;

  const tableCode = toPublicTable(ticket.table).code;
  const minutes = Math.max(1, Math.floor((Date.now() - ticket.createdAt.getTime()) / 60_000));
  await alertRoles(ticket.venueId, [...prepareRolesFor(ticket.station), "MANAGER"], {
    kind: "TICKET_REMINDER",
    title: `Заказ не принят · ${SECTION_LABEL[ticket.station]}`,
    body: `Стол ${tableCode} · ждёт ${minutes} мин`,
    tag: `ticket:${ticket.id}`,
    renotify: true,
    ts: Date.now(),
    tableCode,
    station: ticket.station,
    venueId: ticket.venueId,
    venueSlug: publicVenueSlug(ticket.venue.slug),
    vibrate: [500, 150, 500, 150, 500, 150, 500],
  });
}

/* ------------------------------------------------------------------------ */
/* "Not accepted" reminders                                                 */
/* ------------------------------------------------------------------------ */

// A ticket forgotten at closing, with the shift left open overnight, stops
// chiming after this many rounds (about half an hour).
const REMINDER_MAX_ROUNDS = 15;

/**
 * Like a seatbelt chime: a ticket nobody accepted re-alerts its station and
 * the manager every TICKET_REMINDER_MINUTES until someone taps «Принять».
 * Only the stations with that step (the kitchen) and only tickets of an open
 * shift are reminded. Each round is claimed with an
 * atomic update, so even two server instances never send it twice.
 */
async function runTicketReminders(now = new Date()) {
  const cutoff = new Date(now.getTime() - env.TICKET_REMINDER_MINUTES * 60_000);

  const due = await prisma.stationTicket.findMany({
    where: {
      status: "NEW",
      station: { in: ACCEPT_SECTIONS },
      shift: { status: "OPEN" },
      reminderCount: { lt: REMINDER_MAX_ROUNDS },
      OR: [{ lastRemindedAt: null, createdAt: { lte: cutoff } }, { lastRemindedAt: { lte: cutoff } }],
    },
    orderBy: { createdAt: "asc" },
    take: 100,
    select: { id: true, lastRemindedAt: true },
  });

  const claimedIds: string[] = [];
  for (const ticket of due) {
    const claimed = await prisma.stationTicket.updateMany({
      where: { id: ticket.id, status: "NEW", lastRemindedAt: ticket.lastRemindedAt },
      data: { lastRemindedAt: now, reminderCount: { increment: 1 } },
    });
    if (claimed.count === 1) claimedIds.push(ticket.id);
  }

  // In parallel: one ticket's slow pushes never hold back another's reminder.
  await Promise.all(
    claimedIds.map((ticketId) =>
      notifyTicketReminder(ticketId).catch((e) => {
        console.warn("push notifyTicketReminder failed", e);
      })
    )
  );
}

/*
 * The loop runs only while a shift is open: every round is a database query,
 * and a query every few seconds around the clock would keep the (paid)
 * database awake all night. It starts when a shift opens (or at boot, if one
 * is open) and stops when the last open shift closes.
 */
let reminderTimer: NodeJS.Timeout | null = null;
let reminderRunning = false;
// Bumped on every start and stop: a decision made on an older read of the
// shifts never undoes a newer one (a shift opened while a close was checked).
let reminderEpoch = 0;

// Often enough that a reminder is at most a quarter of its interval late
// (2 min → every 30 s, so it still comes before the station's own fallback
// reminder at 165 s).
const REMINDER_TICK_MS = Math.min(30_000, Math.max(1_000, (env.TICKET_REMINDER_MINUTES * 60_000) / 4));

/** A shift opened: the reminders run. No database read. */
export function wakeTicketReminders() {
  reminderEpoch += 1;
  if (reminderTimer) return;

  reminderTimer = setInterval(() => {
    if (reminderRunning) return;
    reminderRunning = true;
    runTicketReminders()
      .catch((e) => console.warn("ticket reminders failed", e))
      .finally(() => {
        reminderRunning = false;
      });
  }, REMINDER_TICK_MS);

  reminderTimer.unref?.();
}

const anyOpenShift = () => prisma.shift.findFirst({ where: { status: "OPEN" }, select: { id: true } });

/** A shift closed: the reminders stop if no shift is open anywhere any more. */
export async function sleepTicketRemindersIfNoShift() {
  const epoch = reminderEpoch;
  const open = await anyOpenShift();
  if (open || epoch !== reminderEpoch || !reminderTimer) return;
  clearInterval(reminderTimer);
  reminderTimer = null;
  reminderEpoch += 1;
}

/** Boot: the reminders run if a shift is open — or if that can't be read (the next close stops them). */
export function startTicketReminders() {
  const epoch = reminderEpoch;
  anyOpenShift()
    .then((open) => {
      if (open && epoch === reminderEpoch) wakeTicketReminders();
    })
    .catch((e) => {
      console.warn("ticket reminders: open shift check failed, running them", e);
      if (epoch === reminderEpoch) wakeTicketReminders();
    });
}
