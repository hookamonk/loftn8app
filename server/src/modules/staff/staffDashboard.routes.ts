import { Router } from "express";
import { z } from "zod";
import { prisma } from "../../db/prisma";
import { asyncHandler } from "../../utils/asyncHandler";
import { HttpError } from "../../utils/httpError";
import { validate } from "../../middleware/validate";
import { requireStaffAuth } from "./staff.middleware";
import { cashbackFor, lockCashback, nextPragueMidnight, spendCashback, summarizeLoyalty } from "../../utils/loyalty";
import { callAlertKind, notifyPaymentRequested } from "../staff/push.service";
import { parsePaymentItemsJson } from "../payments/paymentAllocation";
import {
  findPendingBill,
  loadTableBill,
  pendingBillWhere,
  staleBillLines,
  writePendingBill,
} from "../payments/billLines";
import { getOpenShiftOrThrow, lockOpenShift } from "./shiftCache";
import { addStaffClient, emitStaffEvent } from "./staffEvents";
import { cleanDeviceId, staffDeviceOf } from "./staffDevice";
import { upsertOpenTableOrder } from "./openOrder";
import { runOnce } from "./sentOnce";
import { staffMenu } from "../menu/menu.routes";
import { attachGuest, cardTail, detachGuest, openTable, searchGuests } from "./tableGuests.service";
import { ackStationCalls, openStationCalls, stationCallTag } from "./stationCalls.service";
import { cancelTableLines, moveTableLines, type TableLine } from "./tableLines.service";
import { emitGuestEvent } from "../guest/guestEvents";
import {
  notifyGuestCallUpdated,
  notifyGuestPayment,
  notifyGuestsBillIssued,
  notifyGuestsOrderCreated,
} from "../guest/guestPush.service";
import { expireGuestSessionIfInactiveAfterPayment } from "../guest/sessionExpiry";
import type { Prisma, CallType, MenuSection, StaffRole } from "@prisma/client";
import {
  STATION_CALL_ALERT_ROLES,
  answersStationCalls,
  callTypesForRole,
  canHandlePayments,
  canPrepare,
  canTakeOrderRequests,
  canWorkTables,
  carryRolesFor,
  orderSectionsForRole,
  ticketSectionsForRole,
} from "./roles";
import { toPublicTable } from "./tableView";
import { portionOf } from "../../utils/portion";
import { fitsSet, setPickKind } from "../../utils/setPicks";
import { staffCallMessage } from "../calls/hookahReasons";
import {
  announceOrderStatus,
  cancelOrderLine,
  createStationTickets,
  doneVisibleSince,
  justReady,
  notifyTicketsCreated,
  readyTag,
  refreshOrderStatus,
  ticketsToAccept,
} from "./tickets.service";

export const staffDashboardRouter = Router();
staffDashboardRouter.use(requireStaffAuth);

const IdParamSchema = z.object({
  id: z.string().min(1),
});

// Realtime channel (Server-Sent Events). The dashboard keeps this open and
// receives "refresh now" events instantly; polling remains as a fallback.
staffDashboardRouter.get("/events", (req, res) => {
  const venueId = req.staff!.venueId;
  const role = req.staff!.role;

  res.status(200);
  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  // Disable proxy buffering (nginx / some PaaS) so events are delivered live.
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders?.();

  // Tell the browser to reconnect quickly and send an initial event so the
  // client knows the channel is live.
  res.write("retry: 3000\n\n");
  res.write(`event: ready\ndata: ${JSON.stringify({ at: Date.now() })}\n\n`);

  const remove = addStaffClient(venueId, role, res, cleanDeviceId(req.query.device));

  req.on("close", () => {
    remove();
    res.end();
  });
});

// A guest tapping "Call the waiter" in the menu IS the request to order: staff
// accept it under Orders, walk to the table and punch the order in there. Only
// plain service calls (hookah / free-text message / bill) stay under Calls —
// see callTypesForRole in roles.ts for who answers which.

/** Everything that shows up in the staff "Orders" tab as an incoming request. */
function orderRequestWhere(): Prisma.StaffCallWhereInput {
  return { type: "WAITER" };
}

function isOrderRequestCall(call: { type: CallType }) {
  return call.type === "WAITER";
}

/**
 * Everything waiting for this role: new calls and order requests, bills to
 * take, tickets to accept, tickets just made to carry out, station calls. At
 * most OPEN_ALERTS_LIMIT of each — the summary badges count these lists.
 */
const OPEN_ALERTS_LIMIT = 60;

async function openWorkForRole(venueId: number, shift: { id: string }, role: StaffRole) {
  const types = callTypesForRole(role);
  const sections = ticketSectionsForRole(role);
  const toAccept = sections.filter((section) => canPrepare(role, section));
  const toCarry = sections.filter((section) => carryRolesFor(section).includes(role));
  const readySince = doneVisibleSince();
  const table = { select: { code: true, label: true } } as const;
  const newest = { createdAt: "desc" } as const;

  const [requests, calls, payments, newTickets, readyTickets, stationCalls] = await Promise.all([
    canTakeOrderRequests(role)
      ? prisma.staffCall.findMany({
          where: { status: "NEW", ...orderRequestWhere(), table: { venueId }, session: { shiftId: shift.id } },
          select: { id: true, type: true, message: true, table },
          orderBy: newest,
          take: OPEN_ALERTS_LIMIT,
        })
      : Promise.resolve([]),
    types.length
      ? prisma.staffCall.findMany({
          where: {
            status: "NEW",
            type: { in: types },
            table: { venueId },
            session: { shiftId: shift.id },
          },
          select: { id: true, type: true, message: true, table },
          orderBy: newest,
          take: OPEN_ALERTS_LIMIT,
        })
      : Promise.resolve([]),
    canHandlePayments(role)
      ? prisma.paymentRequest.findMany({
          where: { status: "PENDING", table: { venueId }, session: { shiftId: shift.id } },
          select: { id: true, table },
          orderBy: newest,
          take: OPEN_ALERTS_LIMIT,
        })
      : Promise.resolve([]),
    toAccept.length
      ? prisma.stationTicket.findMany({
          where: { venueId, shiftId: shift.id, status: "NEW", station: { in: toAccept } },
          select: { id: true, station: true, table },
          orderBy: newest,
          take: OPEN_ALERTS_LIMIT,
        })
      : Promise.resolve([]),
    toCarry.length
      ? prisma.stationTicket.findMany({
          where: { venueId, shiftId: shift.id, station: { in: toCarry }, ...justReady(readySince) },
          select: {
            id: true,
            station: true,
            byReadiness: true,
            table,
            // «По готовности»: the latest batch of dishes just made.
            items: { where: { readyAt: { gte: readySince } }, select: { readyAt: true } },
          },
          orderBy: newest,
          take: OPEN_ALERTS_LIMIT,
        })
      : Promise.resolve([]),
    answersStationCalls(role) ? openStationCalls(venueId, shift.id) : Promise.resolve([]),
  ]);
  return { requests, calls, payments, newTickets, readyTickets, stationCalls };
}

/**
 * What the role was alerted about and that still waits. Tags and kinds are
 * exactly those of the live alert and the push, so a screen that missed both
 * (connection dropped, push lost) still beeps once from its regular summary
 * refresh — and never twice.
 */
type OpenAlert = { tag: string; kind: string; tableCode: string; station?: MenuSection | null };

function openAlerts(role: StaffRole, work: Awaited<ReturnType<typeof openWorkForRole>>): OpenAlert[] {
  const code = (t: { code: string; label: string | null }) => toPublicTable(t).code;
  return [
    ...[...work.requests, ...work.calls].map((call) => ({
      tag: `call_new:${call.id}`,
      kind: callAlertKind(call.type, call.message),
      tableCode: code(call.table),
      station: call.type === "HOOKAH" ? ("HOOKAH" as const) : null,
    })),
    ...work.payments.map((pr) => ({ tag: `payment_pending:${pr.id}`, kind: "PAYMENT_REQUESTED", tableCode: code(pr.table) })),
    ...work.newTickets.map((t) => ({ tag: `ticket:${t.id}`, kind: "TICKET_NEW", tableCode: code(t.table), station: t.station })),
    ...work.readyTickets.map((t) => {
      const latest = t.items.reduce<Date | null>(
        (max, item) => (item.readyAt && (!max || item.readyAt > max) ? item.readyAt : max),
        null
      );
      return {
        tag: t.byReadiness && latest ? readyTag(t.id, latest) : `ticket_ready:${t.id}`,
        kind: "TICKET_READY",
        tableCode: code(t.table),
        station: t.station,
      };
    }),
    // «Кухня / Бар зовёт официанта» (the admin answers it but is never alerted).
    ...(STATION_CALL_ALERT_ROLES.includes(role) ? work.stationCalls : []).map((call) => ({
      tag: stationCallTag(call.lastId),
      kind: "CALL_CREATED",
      tableCode: call.who,
    })),
  ];
}

function forbidStations(role: StaffRole) {
  if (!canWorkTables(role)) {
    throw new HttpError(403, "FORBIDDEN", "Недоступно для этого аккаунта");
  }
}

/** Bills, closing a table, attaching guests: waiter, manager, admin. */
function requirePayments(role: StaffRole) {
  if (!canHandlePayments(role)) {
    throw new HttpError(403, "FORBIDDEN", "Только официант или менеджер");
  }
}

const SHIFT_CLOSED_TEXT = "Смена закрыта";
const BILL_CHANGED_TEXT = "Счёт изменился — обновите стол";

/** Names of the signed-in guests at a table, newest first, each once. */
function guestNames(sessions: Array<{ user: { id: string; name: string } | null }>) {
  const seen = new Set<string>();
  const names: string[] = [];
  for (const candidate of sessions) {
    if (!candidate.user || seen.has(candidate.user.id)) continue;
    seen.add(candidate.user.id);
    // An account without a name (Apple can hide it) still shows that someone signed in.
    names.push(candidate.user.name?.trim() || "Гость с аккаунтом");
  }
  return names;
}

/** The lines still owed, as the table screen lists them and a bill snapshots them. */
function payableItemsOf(lines: Awaited<ReturnType<typeof loadTableBill>>["lines"]) {
  return lines.map(({ order, item, qty }) => ({
    orderId: order.id,
    orderItemId: item.id,
    menuItemId: item.menuItem.id,
    name: item.menuItem.name,
    // Czech name for the guest app (bill snapshots carry it).
    nameCs: item.menuItem.nameCs ?? null,
    // «0,5L» / «0,33L»: the same drink in two sizes under one name.
    portion: portionOf(item.menuItem.description),
    qty,
    unitPriceCzk: item.priceCzk,
    totalCzk: qty * item.priceCzk,
    comment: item.comment ?? undefined,
  }));
}

/** A bill's total; an old bill without a stored total is the sum of its lines. */
function billTotalOf(bill: { billTotalCzk: number; itemsJson: Prisma.JsonValue }) {
  return bill.billTotalCzk || parsePaymentItemsJson(bill.itemsJson).reduce((sum, item) => sum + item.totalCzk, 0);
}

/**
 * What the waiter collects for a bill: total − the cashback the guest uses
 * (their usable balance, at most the bill) + tip. One formula for the table
 * screen (pendingPayment.dueCzk) and /confirm (checked against expectedDueCzk),
 * so the amount confirmed is exactly the amount the waiter was shown.
 */
function billDue(params: { billTotalCzk: number; useLoyalty: boolean; availableCashbackCzk: number; tipCzk: number }) {
  const billTotalCzk = params.billTotalCzk;
  const loyaltyAppliedCzk = params.useLoyalty ? Math.min(params.availableCashbackCzk, Math.max(billTotalCzk, 0)) : 0;
  const amountCzk = Math.max(billTotalCzk - loyaltyAppliedCzk, 0);
  // The tip rides on top: never part of amountCzk (cashback base, revenue).
  const tipCzk = Math.max(params.tipCzk, 0);
  return { billTotalCzk, loyaltyAppliedCzk, amountCzk, tipCzk, dueCzk: amountCzk + tipCzk };
}

// summary
staffDashboardRouter.get(
  "/summary",
  asyncHandler(async (req, res) => {
    const venueId = req.staff!.venueId;
    const role = req.staff!.role;

    const shift = await getOpenShiftOrThrow(venueId);
    const [work, toAccept] = await Promise.all([
      openWorkForRole(venueId, shift, role),
      ticketsToAccept(venueId, shift.id, role),
    ]);

    res.json({
      ok: true,
      shift: {
        id: shift.id,
        openedAt: shift.openedAt,
      },
      // The "Orders" badge: everything waiting for an action from THIS role —
      // guest order requests and tickets to accept.
      newOrders: work.requests.length + toAccept,
      // Guests' service calls + «Кухня / Бар зовёт официанта».
      newCalls: work.calls.length + work.stationCalls.length,
      pendingPayments: work.payments.length,
      alerts: openAlerts(role, work),
    });
  })
);

// ORDERS
const CreateTableOrderSchema = z.object({
  tableId: z.number().int().positive(),
  sessionId: z.string().min(1),
  // The comment to the whole order: on top of every station card of this send.
  comment: z.string().max(500).optional(),
  items: z
    .array(
      z.object({
        menuItemId: z.number().int().positive(),
        // Up to 999: an EXTRA at 1 Kč is punched as many times as it costs.
        qty: z.number().int().min(1).max(999),
        comment: z.string().max(300).optional(),
        // A sushi set: the sushi the waiter picked for it (0 Kč lines under it).
        picks: z
          .array(
            z.object({
              menuItemId: z.number().int().positive(),
              qty: z.number().int().min(1).max(50),
              // A comment to this sushi only («без огурца»).
              comment: z.string().max(300).optional(),
            })
          )
          .max(50)
          .optional(),
      })
    )
    .min(1)
    .max(100),
  // Kitchen: «По готовности» (each dish when ready) or «Всё вместе».
  serveMode: z.enum(["readiness", "together"]).optional(),
  // The same order sent again after its answer was lost (see sentOnce.ts).
  clientOrderId: z.string().trim().min(8).max(120).optional(),
});

/**
 * The picks of every sushi set in the order, checked against the menu: the
 * line must be a set and come once (qty 1), every pick must be an active dish
 * of the set's own category that fits the set (SUSHI MENU 1 — ura maki only…).
 * The same dish picked twice with the same comment is one pick with the
 * quantities added up.
 */
async function resolveSetPicks(
  venueId: number,
  lines: z.infer<typeof CreateTableOrderSchema>["items"],
  menuById: Map<number, { id: number; name: string; description: string | null; categoryId: number }>
) {
  const pickIds = Array.from(new Set(lines.flatMap((line) => (line.picks ?? []).map((pick) => pick.menuItemId))));
  if (pickIds.length === 0) return lines.map(() => [] as Array<{ menuItemId: number; qty: number; comment: string | null }>);

  const pickItems = await prisma.menuItem.findMany({
    where: { id: { in: pickIds }, isActive: true, category: { venueId } },
    select: { id: true, name: true, categoryId: true },
  });
  const pickById = new Map(pickItems.map((item) => [item.id, item]));

  return lines.map((line) => {
    if (!line.picks?.length) return [];
    const set = menuById.get(line.menuItemId)!;
    const kind = setPickKind(set);
    if (!kind) throw new HttpError(400, "NOT_A_SET", `${set.name} — не сет, суши к нему не добавляются`);
    if (line.qty !== 1) throw new HttpError(400, "SET_QTY", `${set.name}: каждый сет отправляется отдельно`);

    const merged = new Map<string, { menuItemId: number; qty: number; comment: string | null }>();
    for (const pick of line.picks) {
      const dish = pickById.get(pick.menuItemId);
      if (!dish || dish.categoryId !== set.categoryId || !fitsSet(kind, dish)) {
        throw new HttpError(400, "PICK_INVALID", `${dish?.name ?? "Эта позиция"} не входит в ${set.name}`);
      }
      const comment = pick.comment?.trim() || null;
      const key = `${pick.menuItemId}|${comment ?? ""}`;
      const same = merged.get(key);
      if (same) same.qty += pick.qty;
      else merged.set(key, { menuItemId: pick.menuItemId, qty: pick.qty, comment });
    }
    const picks = Array.from(merged.values());
    if (picks.reduce((sum, pick) => sum + pick.qty, 0) > 50) {
      throw new HttpError(400, "PICKS_TOO_MANY", `${set.name}: слишком много суши`);
    }
    return picks;
  });
}

// Take a line (or part of it) off an order — manager only. The line is reduced
// or removed so every bill stays right, the station sees it crossed out, and
// who / what / why is kept in OrderItemCancellation. Paid lines are refused.
const CancelOrderItemSchema = z.object({
  qty: z.number().int().min(1).max(999).optional(),
  reason: z.string().trim().max(200).optional(),
});

staffDashboardRouter.post(
  "/orders/:orderId/items/:itemId/cancel",
  validate(CancelOrderItemSchema),
  asyncHandler(async (req, res) => {
    const venueId = req.staff!.venueId;
    const shift = await getOpenShiftOrThrow(venueId);
    const body = req.body as z.infer<typeof CancelOrderItemSchema>;

    const result = await cancelOrderLine({
      venueId,
      shiftId: shift.id,
      staffId: req.staff!.staffId,
      role: req.staff!.role,
      orderId: String(req.params.orderId),
      orderItemId: String(req.params.itemId),
      qty: body.qty,
      reason: body.reason,
      deviceId: staffDeviceOf(req),
    });

    res.json({ ok: true, ...result });
  })
);

// The menu the order composer shows: staff-only items included (a side
// punched to a dish, a rental) — guests never see those.
staffDashboardRouter.get(
  "/menu",
  asyncHandler(async (req, res) => {
    const payload = await staffMenu(req.staff!.venueId);
    res.setHeader("Cache-Control", "private, no-store");
    res.json(payload);
  })
);

staffDashboardRouter.post(
  "/table-orders",
  validate(CreateTableOrderSchema),
  asyncHandler(async (req, res) => {
    const venueId = req.staff!.venueId;
    const role = req.staff!.role;
    const sections = orderSectionsForRole(role);
    if (sections.length === 0) {
      throw new HttpError(403, "FORBIDDEN", "Этот аккаунт не принимает заказы");
    }

    const shift = await getOpenShiftOrThrow(venueId);
    const body = req.body as z.infer<typeof CreateTableOrderSchema>;

    const { value: sent, repeat } = await runOnce(
      body.clientOrderId ? `${venueId}:${body.clientOrderId}` : null,
      async () => {
        // The same dish may come twice (two lines with different comments).
        const menuItemIds = Array.from(new Set(body.items.map((item) => item.menuItemId)));

        const [session, menuItems] = await Promise.all([
          prisma.guestSession.findUnique({
            where: { id: body.sessionId },
            select: {
              id: true,
              tableId: true,
              table: { select: { venueId: true } },
              userId: true,
              shiftId: true,
              endedAt: true,
            },
          }),
          prisma.menuItem.findMany({
            where: {
              id: { in: menuItemIds },
              isActive: true,
              category: { venueId, section: { in: sections } },
            },
            select: {
              id: true,
              name: true,
              description: true,
              categoryId: true,
              priceCzk: true,
              station: true,
              category: { select: { section: true } },
            },
          }),
        ]);

        // Venue + active-session is the real boundary. The shift is only used to
        // scope dashboard lists, so do NOT reject when the session's shiftId drifted
        // (e.g. the guest selected items before the shift opened, or a shift cache
        // race) — instead adopt the active session into the current shift below.
        if (
          !session ||
          session.tableId !== body.tableId ||
          session.table.venueId !== venueId ||
          session.endedAt
        ) {
          throw new HttpError(404, "SESSION_NOT_FOUND", "Session not found for this table");
        }
        if (menuItems.length !== menuItemIds.length) {
          throw new HttpError(400, "MENU_ITEM_INVALID", "Some menu items are invalid/inactive");
        }

        const menuById = new Map(menuItems.map((item) => [item.id, item]));
        const picksByLine = await resolveSetPicks(venueId, body.items, menuById);

        return prisma.$transaction(async (tx) => {
          // The table may be closing this very moment (its bill was just paid):
          // under its row lock — the one every close takes — look again, so an
          // order never lands on a visit that has ended.
          await tx.$queryRaw`SELECT id FROM "Table" WHERE id = ${body.tableId} FOR NO KEY UPDATE`;
          // Nor on a shift being closed: its stations no longer show it.
          await lockOpenShift(tx, shift.id, SHIFT_CLOSED_TEXT);
          const live = await tx.guestSession.findUnique({ where: { id: session.id }, select: { endedAt: true } });
          if (!live || live.endedAt) {
            throw new HttpError(409, "TABLE_CLOSED", "Стол уже закрыт — откройте его заново и отправьте заказ");
          }
          if (session.shiftId !== shift.id) {
            await tx.guestSession.update({
              where: { id: session.id },
              data: { shiftId: shift.id },
            });
          }

          // The order comment stays on the station cards only (not on the guests' order).
          const order = await upsertOpenTableOrder(tx, {
            tableId: body.tableId,
            sessionId: session.id,
            userId: session.userId,
            shiftId: shift.id,
          });

          // One ticket per station: food → kitchen, drinks and hookahs → bar. An
          // item may name its own station (a dessert the bar serves).
          const ticketIds = await createStationTickets(tx, {
            venueId,
            tableId: body.tableId,
            orderId: order.id,
            shiftId: shift.id,
            staffId: req.staff!.staffId,
            serveMode: body.serveMode,
            comment: body.comment,
            lines: body.items.map((it, index) => {
              const menuItem = menuById.get(it.menuItemId)!;
              return {
                menuItemId: it.menuItemId,
                qty: it.qty,
                comment: it.comment,
                priceCzk: menuItem.priceCzk,
                section: menuItem.station ?? menuItem.category.section,
                picks: picksByLine[index],
              };
            }),
          });

          const statusChange = await refreshOrderStatus(tx, order.id);

          // Close EVERY open order-request for this table's session once the staff
          // has placed the order — not just the one passed in. Otherwise a lingering
          // request keeps the guest's "Order" button stuck on "Sent" and blocks any
          // follow-up order (dozakaz). With them cleared, the guest can immediately
          // request more, which fires a fresh staff notification.
          await tx.staffCall.updateMany({
            where: {
              tableId: body.tableId,
              ...orderRequestWhere(),
              status: { in: ["NEW", "ACKED"] },
              session: { shiftId: shift.id },
            },
            data: {
              status: "DONE",
            },
          });

          return { orderId: order.id, ticketIds, statusChange };
        }, { timeout: 15000, maxWait: 5000 });
      }
    );
    const { orderId, ticketIds, statusChange } = sent;
    // Sent before, its answer lost: the same answer again — nothing new to announce.
    if (repeat) {
      res.json({ ok: true, order: { id: orderId }, ticketIds });
      return;
    }

    // Whoever punched the order hears nothing about it on their own device.
    void notifyTicketsCreated(ticketIds, { exceptDevice: staffDeviceOf(req) }).catch((e) => {
      console.warn("push notifyTicketsCreated failed", e);
    });
    emitStaffEvent(venueId, { kind: "DATA_CHANGED" });

    emitGuestEvent(body.tableId, "order-created");
    // "Order received" covers the new lines; a status move it caused (an add-on
    // reopening a served order is not possible — those start a new order) only
    // needs the feed refresh.
    announceOrderStatus(statusChange, { push: false });

    void notifyGuestsOrderCreated(orderId).catch((e) => {
      console.warn("guest push notifyGuestsOrderCreated failed", e);
    });

    res.json({ ok: true, order: { id: orderId }, ticketIds });
  })
);

staffDashboardRouter.get(
  "/tables",
  asyncHandler(async (req, res) => {
    const venueId = req.staff!.venueId;
    const role = req.staff!.role;
    forbidStations(role);
    const shift = await getOpenShiftOrThrow(venueId);

    const sessions = await prisma.guestSession.findMany({
      where: {
        shiftId: shift.id,
        endedAt: null,
        table: { venueId },
      },
      orderBy: [{ startedAt: "desc" }],
      include: {
        table: {
          select: {
            id: true,
            code: true,
            label: true,
          },
        },
        // Floor roles see who sits there — never phone numbers or card numbers.
        user: {
          select: {
            id: true,
            name: true,
          },
        },
        orders: {
          where: {
            status: { in: ["NEW", "ACCEPTED", "IN_PROGRESS"] },
          },
          select: {
            id: true,
            createdAt: true,
            items: {
              select: {
                qty: true,
                priceCzk: true,
                parentItemId: true,
              },
            },
          },
        },
        calls: {
          where: {
            status: { in: ["NEW", "ACKED"] },
            type: { in: callTypesForRole(role) },
          },
          select: {
            id: true,
            createdAt: true,
            status: true,
            type: true,
          },
        },
        // The bill waiting, and those paid (only to spot a paid table below).
        payments: {
          where: {
            status: { in: ["PENDING", "CONFIRMED"] },
          },
          select: {
            createdAt: true,
            status: true,
            confirmedAt: true,
          },
        },
      },
    });

    // A table paid in full closes at the payment. One can be left open after
    // a payment only when its last unpaid lines were then removed or moved:
    // its sessions still end after the post-payment grace — checked here only
    // for sessions that sat at a table paid since they arrived, nothing waiting.
    const paidAtByTable = new Map<number, number>();
    const billWaiting = new Set<number>();
    for (const session of sessions) {
      for (const payment of session.payments) {
        if (payment.status === "PENDING") {
          billWaiting.add(session.tableId);
          continue;
        }
        const paidAt = (payment.confirmedAt ?? payment.createdAt).getTime();
        if (paidAt > (paidAtByTable.get(session.tableId) ?? 0)) paidAtByTable.set(session.tableId, paidAt);
      }
    }

    // A table can have several open sessions (two guests, or one guest who
    // opened the QR in the camera and then in Safari). The table is all of
    // them together — never just the newest one, which may be a guest that
    // hasn't signed in and has ordered nothing.
    const sessionsByTable = new Map<number, Array<(typeof sessions)[number]>>();
    for (const session of sessions) {
      const paidAt = paidAtByTable.get(session.tableId);
      if (paidAt !== undefined && paidAt >= session.startedAt.getTime() && !billWaiting.has(session.tableId)) {
        const expiry = await expireGuestSessionIfInactiveAfterPayment(session.id, {
          id: session.id,
          endedAt: session.endedAt,
          startedAt: session.startedAt,
          tableId: session.tableId,
          shiftId: shift.id,
        });
        if (expiry.expired) continue;
      }
      const list = sessionsByTable.get(session.tableId) ?? [];
      list.push(session); // newest first
      sessionsByTable.set(session.tableId, list);
    }

    // The list carries no capabilities: the client reads them from
    // GET /tables/:id only, and a closure check per table here was ~7 queries each.
    const tables = Array.from(sessionsByTable.values()).map((tableSessions) => {
      const session = tableSessions.find((candidate) => candidate.user) ?? tableSessions[0];
      const orders = tableSessions.flatMap((candidate) => candidate.orders);
      const calls = tableSessions.flatMap((candidate) => candidate.calls);
      const payments = tableSessions.flatMap((candidate) =>
        candidate.payments.filter((payment) => payment.status === "PENDING")
      );
      // «🍽 N»: dishes, not rows — sushi picked for a set are part of the set,
      // and an EXTRA (≤ 1 Kč, punched as many times as it costs) is one thing.
      const openItemsCount = orders.reduce(
        (sum, order) =>
          sum +
          order.items.reduce((itemSum, item) => {
            if (item.parentItemId) return itemSum;
            return itemSum + (item.priceCzk <= 1 ? 1 : item.qty);
          }, 0),
        0
      );
      const firstStartedAt = tableSessions.reduce(
        (earliest, candidate) => (candidate.startedAt < earliest ? candidate.startedAt : earliest),
        session.startedAt
      );
      const lastActivityAt = [
        ...tableSessions.map((candidate) => candidate.startedAt),
        ...orders.map((order) => order.createdAt),
        ...calls.map((call) => call.createdAt),
        ...payments.map((payment) => payment.createdAt),
      ].reduce((latest, current) => (current > latest ? current : latest), firstStartedAt);

      return {
        table: toPublicTable(session.table),
        session: {
          id: session.id,
          startedAt: firstStartedAt,
          user: session.user,
        },
        // Everyone signed in at the table.
        guests: guestNames(tableSessions),
        isActive: true,
        openItemsCount,
        activeCallsCount: calls.length,
        pendingPaymentsCount: payments.length,
        lastActivityAt,
      };
    });

    const sortedTables = tables
      .sort((left, right) => left.table.code.localeCompare(right.table.code, undefined, { numeric: true }));

    // Waiters and managers see every other table of the venue too, to open it
    // with one tap (guests who didn't scan, pre-orders).
    const freeTables = canHandlePayments(role)
      ? (
          await prisma.table.findMany({
            where: { venueId, id: { notIn: Array.from(sessionsByTable.keys()) } },
            select: { id: true, code: true, label: true },
          })
        )
          .map((table) => ({ id: table.id, code: toPublicTable(table).code }))
          .sort((left, right) => left.code.localeCompare(right.code, undefined, { numeric: true }))
      : [];

    res.json({ ok: true, tables: sortedTables, freeTables });
  })
);

staffDashboardRouter.post(
  "/tables/:id/disconnect",
  asyncHandler(async (req, res) => {
    const venueId = req.staff!.venueId;
    // Closing a table is part of settling it: waiter / manager only (not HOOKAH).
    requirePayments(req.staff!.role);
    const shift = await getOpenShiftOrThrow(venueId);
    const tableId = Number(req.params.id);

    if (!Number.isFinite(tableId) || tableId <= 0) {
      throw new HttpError(400, "TABLE_ID_INVALID", "Table id is invalid");
    }

    // Under the table's row lock, as every close: an order sent at the same
    // moment either lands first (the bill is open again, the close is
    // refused) or finds the table closed.
    const { closed, endedAt } = await prisma.$transaction(async (tx) => {
      const found = await tx.$queryRaw<unknown[]>`SELECT id FROM "Table" WHERE id = ${tableId} AND "venueId" = ${venueId} FOR NO KEY UPDATE`;
      if (found.length === 0) throw new HttpError(404, "TABLE_NOT_FOUND", "Стол не найден");
      const endedAt = new Date();
      const closed = await closeOpenSessions(tx, { tableId, shiftId: shift.id, requirePayment: false, endedAt });
      if (!closed) {
        throw new HttpError(409, "TABLE_SESSION_NOT_SETTLED", "Сессию можно закрыть только после полной оплаты счета.");
      }
      return { closed, endedAt };
    }, { timeout: 15000, maxWait: 5000 });

    // Already closed (by another phone, or a payment): nothing more to tell anyone.
    if (closed.length > 0) {
      emitGuestEvent(tableId, "session-ended");
      emitStaffEvent(venueId, { kind: "DATA_CHANGED" });
    }

    res.json({ ok: true, sessionId: closed[0] ?? null, closedSessionIds: closed, endedAt: endedAt.toISOString() });
  })
);

const TableLinesSchema = z
  .array(z.object({ orderItemId: z.string().min(1), qty: z.number().int().min(1).max(999) }))
  .min(1)
  .max(100);

// «Кухня / Бар зовёт официанта»: open calls and «Иду».
staffDashboardRouter.get(
  "/station-calls",
  asyncHandler(async (req, res) => {
    const venueId = req.staff!.venueId;
    const shift = await getOpenShiftOrThrow(venueId);
    const calls = answersStationCalls(req.staff!.role) ? await openStationCalls(venueId, shift.id) : [];
    res.setHeader("Cache-Control", "private, no-store");
    res.json({ ok: true, calls });
  })
);

staffDashboardRouter.post(
  "/station-calls/:station/ack",
  asyncHandler(async (req, res) => {
    const venueId = req.staff!.venueId;
    const shift = await getOpenShiftOrThrow(venueId);
    const station = z.enum(["DISHES", "DRINKS", "HOOKAH"]).parse(req.params.station);
    const result = await ackStationCalls(
      { venueId, shiftId: shift.id, staffId: req.staff!.staffId, role: req.staff!.role },
      station
    );
    res.json({ ok: true, ...result });
  })
);

// Regulars who didn't scan: find their account, open the table, attach them.
staffDashboardRouter.get(
  "/guests/search",
  asyncHandler(async (req, res) => {
    requirePayments(req.staff!.role);
    const venueId = req.staff!.venueId;
    const shift = await getOpenShiftOrThrow(venueId);
    const guests = await searchGuests(
      { venueId, shiftId: shift.id, staffId: req.staff!.staffId },
      String(req.query.q ?? "")
    );
    res.setHeader("Cache-Control", "private, no-store");
    res.json({ ok: true, guests });
  })
);

staffDashboardRouter.post(
  "/tables/:id/open",
  asyncHandler(async (req, res) => {
    requirePayments(req.staff!.role);
    const venueId = req.staff!.venueId;
    const shift = await getOpenShiftOrThrow(venueId);
    const result = await openTable({ venueId, shiftId: shift.id, staffId: req.staff!.staffId }, Number(req.params.id));
    res.json({ ok: true, ...result });
  })
);

staffDashboardRouter.post(
  "/tables/:id/guests",
  validate(z.object({ userId: z.string().trim().min(1).max(64) })),
  asyncHandler(async (req, res) => {
    requirePayments(req.staff!.role);
    const venueId = req.staff!.venueId;
    const shift = await getOpenShiftOrThrow(venueId);
    const result = await attachGuest(
      { venueId, shiftId: shift.id, staffId: req.staff!.staffId },
      Number(req.params.id),
      (req.body as { userId: string }).userId
    );
    res.json({ ok: true, ...result });
  })
);

staffDashboardRouter.delete(
  "/tables/:id/guests/:sessionId",
  asyncHandler(async (req, res) => {
    requirePayments(req.staff!.role);
    const venueId = req.staff!.venueId;
    const shift = await getOpenShiftOrThrow(venueId);
    const result = await detachGuest(
      { venueId, shiftId: shift.id, staffId: req.staff!.staffId },
      Number(req.params.id),
      String(req.params.sessionId)
    );
    res.json({ ok: true, ...result });
  })
);

// Manager: every table of the venue to move lines to.
staffDashboardRouter.get(
  "/tables/choices",
  asyncHandler(async (req, res) => {
    const venueId = req.staff!.venueId;
    forbidStations(req.staff!.role);
    const shift = await getOpenShiftOrThrow(venueId);
    const [tables, open] = await Promise.all([
      prisma.table.findMany({
        where: { venueId },
        orderBy: { id: "asc" },
        select: { id: true, code: true, label: true },
      }),
      prisma.guestSession.findMany({
        where: { shiftId: shift.id, endedAt: null, table: { venueId } },
        orderBy: { startedAt: "desc" },
        select: { tableId: true, user: { select: { id: true, name: true } } },
      }),
    ]);
    const byTable = new Map<number, Array<{ user: { id: string; name: string } | null }>>();
    for (const session of open) byTable.set(session.tableId, [...(byTable.get(session.tableId) ?? []), session]);
    res.json({
      ok: true,
      tables: tables
        .map((table) => ({
          id: table.id,
          code: toPublicTable(table).code,
          busy: byTable.has(table.id),
          guests: guestNames(byTable.get(table.id) ?? []),
        }))
        .sort((a, b) => a.code.localeCompare(b.code, undefined, { numeric: true })),
    });
  })
);

// Manager: «Удалить» chosen lines (not paid, not on a bill being paid).
staffDashboardRouter.post(
  "/tables/:id/items/cancel",
  validate(z.object({ lines: TableLinesSchema, reason: z.string().trim().max(200).optional() })),
  asyncHandler(async (req, res) => {
    const venueId = req.staff!.venueId;
    const shift = await getOpenShiftOrThrow(venueId);
    const body = req.body as { lines: TableLine[]; reason?: string };
    const result = await cancelTableLines(
      { venueId, shiftId: shift.id, staffId: req.staff!.staffId, role: req.staff!.role, deviceId: staffDeviceOf(req) },
      Number(req.params.id),
      body.lines,
      body.reason
    );
    res.json({ ok: true, ...result });
  })
);

// Manager: «Перенести» chosen lines to another table.
staffDashboardRouter.post(
  "/tables/:id/items/move",
  validate(z.object({ toTableId: z.number().int().positive(), lines: TableLinesSchema })),
  asyncHandler(async (req, res) => {
    const venueId = req.staff!.venueId;
    const shift = await getOpenShiftOrThrow(venueId);
    const body = req.body as { toTableId: number; lines: TableLine[] };
    const result = await moveTableLines(
      { venueId, shiftId: shift.id, staffId: req.staff!.staffId, role: req.staff!.role },
      Number(req.params.id),
      body.toTableId,
      body.lines
    );
    res.json({ ok: true, ...result });
  })
);

staffDashboardRouter.get(
  "/tables/:id",
  asyncHandler(async (req, res) => {
    const venueId = req.staff!.venueId;
    const role = req.staff!.role;
    forbidStations(role);
    const shift = await getOpenShiftOrThrow(venueId);
    const tableId = Number(req.params.id);

    if (!Number.isFinite(tableId) || tableId <= 0) {
      throw new HttpError(400, "TABLE_ID_INVALID", "Table id is invalid");
    }

    // Whoever settles the table sees the whole bill (hookah included — it is
    // part of what they collect); the hookah master sees his own lines only.
    const sections = canHandlePayments(role) ? null : orderSectionsForRole(role);

    const [openSessions, bill, pendingPayment] = await Promise.all([
      // Every guest who is at the table now (not just the newest session).
      prisma.guestSession.findMany({
        where: { tableId, endedAt: null, shiftId: shift.id, table: { venueId } },
        orderBy: { startedAt: "desc" },
        select: {
          id: true,
          startedAt: true,
          userId: true,
          boundById: true,
          table: { select: { id: true, code: true, label: true } },
          // cardNumber only for the «people» list's card tail (never sent whole).
          user: { select: { id: true, name: true, cardNumber: true } },
        },
      }),
      // The same bill request-payment and the guest's phone compute.
      loadTableBill(prisma, { tableId, shiftId: shift.id, sections }),
      prisma.paymentRequest.findFirst({
        where: pendingBillWhere(tableId, shift.id),
        orderBy: { createdAt: "desc" },
        select: {
          id: true,
          status: true,
          sessionId: true,
          method: true,
          createdAt: true,
          billTotalCzk: true,
          useLoyalty: true,
          tipCzk: true,
          itemsJson: true,
          session: { select: { userId: true, user: { select: { name: true } } } },
        },
      }),
    ]);
    // Venue-scoped: nobody at this table (or not this venue's table) — nothing to show.
    if (openSessions.length === 0) {
      throw new HttpError(404, "TABLE_SESSION_NOT_FOUND", "Active table session not found");
    }
    const primary = openSessions.find((candidate) => candidate.user) ?? openSessions[0];

    // Cashback of everyone signed in at the table and of the bill's payer
    // (cashback belongs to the guest who asked for the bill).
    const payerUserId = pendingPayment?.session.userId ?? null;
    const peopleIds = Array.from(
      new Set([...openSessions.map((candidate) => candidate.userId), payerUserId].filter((id): id is string => !!id))
    );
    const loyaltyTxns = peopleIds.length
      ? await prisma.loyaltyTransaction.findMany({
          where: { userId: { in: peopleIds }, venueId },
          select: { userId: true, cashbackCzk: true, redeemedAmountCzk: true, availableAt: true, createdAt: true },
        })
      : [];
    const loyaltyOf = (userId: string) => summarizeLoyalty(loyaltyTxns.filter((txn) => txn.userId === userId));

    const payableItems = payableItemsOf(bill.lines);
    const billTotalCzk = payableItems.reduce((sum, item) => sum + item.totalCzk, 0);
    const canDisconnect = !pendingPayment && billTotalCzk <= 0;

    res.json({
      ok: true,
      table: toPublicTable(openSessions[0].table),
      session: {
        id: primary.id,
        startedAt: openSessions.reduce(
          (earliest, candidate) => (candidate.startedAt < earliest ? candidate.startedAt : earliest),
          primary.startedAt
        ),
        user: primary.user ? { id: primary.user.id, name: primary.user.name } : null,
      },
      // Everyone signed in at the table.
      guests: guestNames(openSessions),
      // The same, for choosing who pays (cashback) and for «Отвязать».
      people: (() => {
        const seen = new Set<string>();
        const people: Array<{
          sessionId: string;
          userId: string;
          name: string;
          card: string | null;
          attached: boolean;
          cashbackCzk: number;
          cashbackSoonCzk: number;
        }> = [];
        for (const candidate of openSessions) {
          if (!candidate.user || seen.has(candidate.user.id)) continue;
          seen.add(candidate.user.id);
          const loyalty = loyaltyOf(candidate.user.id);
          people.push({
            sessionId: candidate.id,
            userId: candidate.user.id,
            name: candidate.user.name?.trim() || "Гость с аккаунтом",
            card: cardTail(candidate.user.cardNumber),
            attached: !!candidate.boundById,
            // Usable now / earned today, usable from tomorrow (next Prague midnight).
            cashbackCzk: loyalty.availableCzk,
            cashbackSoonCzk: loyalty.pendingCzk,
          });
        }
        return people;
      })(),
      payableItems,
      billTotalCzk,
      pendingPayment: pendingPayment
        ? (() => {
            // What the waiter collects, by the formula /confirm checks it
            // against (`loyaltyAppliedCzk` is written only at confirmation).
            const due = billDue({
              billTotalCzk: billTotalOf(pendingPayment),
              useLoyalty: pendingPayment.useLoyalty && !!payerUserId,
              availableCashbackCzk: payerUserId ? loyaltyOf(payerUserId).availableCzk : 0,
              tipCzk: pendingPayment.tipCzk,
            });
            return {
              id: pendingPayment.id,
              status: pendingPayment.status,
              // Who pays: /confirm refuses the bill if it went to somebody else meanwhile.
              sessionId: pendingPayment.sessionId,
              method: pendingPayment.method,
              createdAt: pendingPayment.createdAt,
              billTotalCzk: due.billTotalCzk,
              useLoyalty: pendingPayment.useLoyalty,
              // Whose account gets the cashback of this bill (null: nobody's).
              payerName: payerUserId ? pendingPayment.session.user?.name?.trim() || "Гость с аккаунтом" : null,
              loyaltyAppliedCzk: due.loyaltyAppliedCzk,
              tipCzk: due.tipCzk,
              dueCzk: due.dueCzk,
            };
          })()
        : null,
      capabilities: {
        canSettle: canHandlePayments(role),
        canDisconnect,
      },
    });
  })
);

const CreateStaffTablePaymentSchema = z.object({
  method: z.enum(["CARD", "CASH"]),
  // Who pays — their account gets the cashback. "none": somebody without an
  // account. Default: the guest signed in at the table.
  payerSessionId: z.string().trim().min(1).max(64).optional(),
  // Take the payer's cashback off this bill (the guest said yes).
  useCashback: z.boolean().optional(),
  // The bill split between guests: only these lines. Default: all unpaid.
  items: z
    .array(z.object({ orderItemId: z.string().trim().min(1), qty: z.number().int().min(1).max(1000) }))
    .min(1)
    .max(300)
    .optional(),
  // «Картой / Наличными · сумма»: the waiter has the money — the bill is
  // confirmed at once. Without it (apps opened before this version) the bill
  // waits for «Подтвердить оплату».
  settle: z.literal(true).optional(),
  // What the waiter saw: the bill and the amount on the button. A bill that
  // comes to anything else is refused (lines added, cashback changed).
  expectedTotalCzk: z.number().int().min(0).optional(),
  expectedDueCzk: z.number().int().min(0).optional(),
}).refine(
  (body) => !body.settle || (body.expectedTotalCzk !== undefined && body.expectedDueCzk !== undefined),
  { message: "settle needs expectedTotalCzk and expectedDueCzk" }
);

staffDashboardRouter.post(
  "/tables/:id/request-payment",
  validate(CreateStaffTablePaymentSchema),
  asyncHandler(async (req, res) => {
    const venueId = req.staff!.venueId;
    requirePayments(req.staff!.role);
    const shift = await getOpenShiftOrThrow(venueId);
    const tableId = Number(req.params.id);

    if (!Number.isFinite(tableId) || tableId <= 0) {
      throw new HttpError(400, "TABLE_ID_INVALID", "Table id is invalid");
    }

    const body = req.body as z.infer<typeof CreateStaffTablePaymentSchema>;

    // The bill goes on the payer's session: confirming it gives THEIR account
    // the cashback. Without a choice — the guest signed in at the table (not
    // simply the newest session, which may be a friend without an account).
    const [seated, bill] = await Promise.all([
      prisma.guestSession.findMany({
        where: { tableId, shiftId: shift.id, endedAt: null, table: { venueId } },
        orderBy: { startedAt: "desc" },
        select: { id: true, userId: true },
      }),
      // Table-wide within the shift — the same bill the table screen and the
      // guest's phone show, whichever session each order hangs on.
      loadTableBill(prisma, { tableId, shiftId: shift.id }),
    ]);
    // Venue-scoped: nobody at this table (or not this venue's table).
    if (seated.length === 0) {
      throw new HttpError(404, "TABLE_SESSION_NOT_FOUND", "Active table session not found");
    }
    // «Без аккаунта» with nobody like that at the table: a session is made for
    // them together with the bill (below), so a refused bill leaves none behind.
    const anonymous = body.payerSessionId === "none";
    let session: { id: string; userId: string | null } | undefined;
    if (anonymous) {
      session = seated.find((candidate) => !candidate.userId);
    } else if (body.payerSessionId) {
      session = seated.find((candidate) => candidate.id === body.payerSessionId);
      if (!session) throw new HttpError(400, "PAYER_NOT_AT_TABLE", "Этого гостя нет за столом — обновите стол");
    } else {
      session = seated.find((candidate) => candidate.userId) ?? seated[0];
    }
    // Cashback can only come off a bill paid by a guest with an account; how
    // much is decided at confirmation (their balance at that moment).
    const useLoyalty = !!body.useCashback && !!session?.userId;

    const payableItems = payableItemsOf(bill.lines);
    if (!payableItems.length) {
      throw new HttpError(409, "NOTHING_TO_PAY", "Nothing left to pay in this tab");
    }

    // A split bill: only the lines (and quantities) this guest pays for.
    let billed = payableItems;
    if (body.items) {
      const byId = new Map(payableItems.map((item) => [item.orderItemId, item]));
      const seen = new Set<string>();
      billed = body.items.map((line) => {
        const source = byId.get(line.orderItemId);
        if (!source || seen.has(line.orderItemId)) {
          throw new HttpError(400, "ITEM_NOT_PAYABLE", "Позиция уже оплачена или убрана — обновите стол");
        }
        if (line.qty > source.qty) throw new HttpError(400, "ITEM_QTY_INVALID", "Неверное количество — обновите стол");
        seen.add(line.orderItemId);
        return { ...source, qty: line.qty, totalCzk: line.qty * source.unitPriceCzk };
      });
    }

    const billTotalCzk = billed.reduce((sum, item) => sum + item.totalCzk, 0);
    if (billTotalCzk <= 0) {
      throw new HttpError(400, "EMPTY_PAYMENT_SELECTION", "Выберите хотя бы одну позицию");
    }
    // The waiter collects what the screen showed: a line added in the
    // meantime (even one the cashback would cover) is not slipped in.
    if (body.settle && billTotalCzk !== body.expectedTotalCzk) {
      throw new HttpError(409, "BILL_CHANGED", BILL_CHANGED_TEXT);
    }
    const itemsJson = billed.map((item) => ({
      orderItemId: item.orderItemId,
      menuItemId: item.menuItemId,
      name: item.name,
      nameCs: item.nameCs,
      qty: item.qty,
      unitPriceCzk: item.unitPriceCzk,
      totalCzk: item.totalCzk,
      comment: item.comment,
    }));

    // One PENDING bill per table (as the guest's phone): written under a lock
    // on the table row, so two taps (or a waiter and a guest's phone) at the
    // same moment can't both create one — two bills for the same lines could
    // each be confirmed, collecting twice.
    const { payment, reissued, settled } = await prisma.$transaction(async (tx) => {
      // NO KEY UPDATE: serialises bill writers on this table but doesn't block
      // orders / calls / sessions being inserted for it (their FK check).
      await tx.$queryRaw`SELECT id FROM "Table" WHERE id = ${tableId} FOR NO KEY UPDATE`;
      await lockOpenShift(tx, shift.id, SHIFT_CLOSED_TEXT);
      // The lines were read before the lock: another phone may have settled,
      // moved or removed them in between. Nothing is written.
      if (await staleBillLines(tx, { tableId, shiftId: shift.id, lines: itemsJson })) {
        throw new HttpError(409, "BILL_CHANGED", BILL_CHANGED_TEXT);
      }

      const existing = await findPendingBill(tx, tableId, shift.id);
      // The guest started paying from their phone a moment ago: their bill
      // (tip, cashback) is confirmed on the table screen, never overwritten.
      if (existing && body.settle) {
        throw new HttpError(409, "PAYMENT_PENDING", "Гость уже начал оплату с телефона — подтвердите её на экране стола");
      }

      const payerSessionId =
        session?.id ?? (await tx.guestSession.create({ data: { tableId, shiftId: shift.id }, select: { id: true } })).id;
      const written = await writePendingBill(tx, existing, {
        tableId,
        sessionId: payerSessionId,
        method: body.method,
        billTotalCzk,
        useLoyalty,
        itemsJson,
        // The tip was the previous payer's choice: a bill re-issued to
        // somebody else starts without one.
        tipCzk: existing?.sessionId === payerSessionId ? undefined : 0,
      });
      if (!body.settle) return { ...written, settled: null };

      const settled = await confirmBill(tx, {
        id: written.payment.id,
        venueId,
        shiftId: shift.id,
        staffId: req.staff!.staffId,
        expectedDueCzk: body.expectedDueCzk,
      });
      return { payment: settled.updated, reissued: false, settled };
    }, { timeout: 15000, maxWait: 5000 });

    if (settled) {
      announceBillConfirmed(venueId, payment.id, payment.tableId, settled.tableClosed);
      res.json({ ok: true, payment, loyaltyAppliedCzk: settled.loyaltyAppliedCzk, tableClosed: settled.tableClosed });
      return;
    }

    void notifyPaymentRequested(payment.id, { exceptDevice: staffDeviceOf(req) }).catch((e: unknown) => {
      console.warn("push notifyPaymentRequested failed", e);
    });

    emitGuestEvent(tableId, "payment-requested");

    // A brand-new bill from the waiter's side — tell the guests it's ready.
    // A re-issue of an existing request is already known to them.
    if (!reissued) {
      void notifyGuestsBillIssued(payment.id).catch((e: unknown) => {
        console.warn("guest push notifyGuestsBillIssued failed", e);
      });
    }

    res.json({ ok: true, payment });
  })
);

// CALLS
const CallsQueryStatusSchema = z.enum(["NEW", "ACKED", "DONE"]).default("NEW");

staffDashboardRouter.get(
  "/calls",
  asyncHandler(async (req, res) => {
    const venueId = req.staff!.venueId;
    const role = req.staff!.role;
    const parsedStatus = CallsQueryStatusSchema.safeParse(req.query.status);
    if (!parsedStatus.success) {
      throw new HttpError(400, "VALIDATION_ERROR", "Invalid status");
    }
    const status = parsedStatus.data;
    const types = callTypesForRole(role);

    const shift = await getOpenShiftOrThrow(venueId);
    if (types.length === 0) {
      return res.json({ ok: true, calls: [] });
    }

    const calls = await prisma.staffCall.findMany({
      where: {
        status,
        type: { in: types },
        table: { venueId },
        session: { shiftId: shift.id },
      },
      orderBy: { createdAt: "desc" },
      include: {
        table: { select: { id: true, code: true, label: true } },
        session: { select: { id: true, user: { select: { id: true, name: true } } } },
      },
    });

    res.json({
      ok: true,
      calls: calls.map((call) => ({
        ...call,
        message: staffCallMessage(call.type, call.message),
        table: toPublicTable(call.table),
      })),
    });
  })
);

staffDashboardRouter.get(
  "/order-requests",
  asyncHandler(async (req, res) => {
    const venueId = req.staff!.venueId;
    const role = req.staff!.role;
    const shift = await getOpenShiftOrThrow(venueId);

    if (!canTakeOrderRequests(role)) {
      return res.json({ ok: true, requests: [] });
    }

    const requests = await prisma.staffCall.findMany({
      where: {
        status: { in: ["NEW", "ACKED"] },
        ...orderRequestWhere(),
        table: { venueId },
        session: { shiftId: shift.id },
      },
      orderBy: { createdAt: "desc" },
      include: {
        table: { select: { id: true, code: true, label: true } },
        session: { select: { id: true, user: { select: { id: true, name: true } } } },
      },
    });

    res.json({
      ok: true,
      requests: requests.map((request) => ({
        id: request.id,
        status: request.status,
        createdAt: request.createdAt,
        table: toPublicTable(request.table),
        session: request.session,
      })),
    });
  })
);

staffDashboardRouter.post(
  "/order-requests/:id/connect",
  asyncHandler(async (req, res) => {
    const venueId = req.staff!.venueId;
    const role = req.staff!.role;
    const shift = await getOpenShiftOrThrow(venueId);

    if (!canTakeOrderRequests(role)) {
      throw new HttpError(403, "FORBIDDEN", "This role cannot take table orders");
    }

    const { id } = IdParamSchema.parse(req.params);
    const request = await prisma.staffCall.findUnique({
      where: { id },
      include: {
        table: { select: { id: true, code: true, label: true, venueId: true } },
        session: { select: { id: true, shiftId: true, user: { select: { id: true, name: true } } } },
      },
    });

    if (!request || !isOrderRequestCall(request)) {
      throw new HttpError(404, "REQUEST_NOT_FOUND", "Order request not found");
    }
    if (request.table.venueId !== venueId || request.session.shiftId !== shift.id) {
      throw new HttpError(404, "REQUEST_NOT_FOUND", "Order request not found");
    }

    // NEW → ACKED in one guarded write: two waiters tapping at once both get
    // the card, but the guest hears "on the way" exactly once.
    const acked = await prisma.staffCall.updateMany({
      where: { id: request.id, status: "NEW" },
      data: { status: "ACKED" },
    });
    const updated = await prisma.staffCall.findUniqueOrThrow({
      where: { id: request.id },
      select: { id: true, status: true, createdAt: true },
    });

    emitGuestEvent(request.tableId, "order-request-acked");
    emitStaffEvent(venueId, { kind: "DATA_CHANGED" });

    if (acked.count === 1) {
      void notifyGuestCallUpdated(request.id).catch((e) => {
        console.warn("guest push notifyGuestCallUpdated failed", e);
      });
    }

    res.json({
      ok: true,
      request: {
        id: updated.id,
        status: updated.status,
        createdAt: updated.createdAt,
        table: toPublicTable(request.table),
        session: request.session,
      },
    });
  })
);

// A request that will never turn into an order (guest changed their mind, or
// just had a question) must be closable, otherwise its card would sit in the
// Orders tab forever.
staffDashboardRouter.post(
  "/order-requests/:id/done",
  asyncHandler(async (req, res) => {
    const venueId = req.staff!.venueId;
    if (!canTakeOrderRequests(req.staff!.role)) {
      throw new HttpError(403, "FORBIDDEN", "This role cannot take table orders");
    }
    const shift = await getOpenShiftOrThrow(venueId);

    const { id } = IdParamSchema.parse(req.params);
    const request = await prisma.staffCall.findUnique({
      where: { id },
      select: {
        id: true,
        type: true,
        message: true,
        tableId: true,
        createdAt: true,
        table: { select: { venueId: true } },
        session: { select: { shiftId: true } },
      },
    });

    if (!request || !isOrderRequestCall(request)) {
      throw new HttpError(404, "REQUEST_NOT_FOUND", "Order request not found");
    }
    if (request.table.venueId !== venueId || request.session.shiftId !== shift.id) {
      throw new HttpError(404, "REQUEST_NOT_FOUND", "Order request not found");
    }

    await prisma.staffCall.update({ where: { id: request.id }, data: { status: "DONE" } });

    emitGuestEvent(request.tableId, "order-request-done");
    emitStaffEvent(venueId, { kind: "DATA_CHANGED" });

    res.json({ ok: true });
  })
);

const UpdateCallStatusSchema = z.object({
  status: z.enum(["NEW", "ACKED", "DONE"]),
});

staffDashboardRouter.patch(
  "/calls/:id/status",
  validate(UpdateCallStatusSchema),
  asyncHandler(async (req, res) => {
    const venueId = req.staff!.venueId;
    const role = req.staff!.role;
    await getOpenShiftOrThrow(venueId);

    const { id } = IdParamSchema.parse(req.params);
    const { status } = req.body as z.infer<typeof UpdateCallStatusSchema>;

    const allowedTypes = callTypesForRole(role);

    const call = await prisma.staffCall.findUnique({
      where: { id },
      select: {
        id: true,
        type: true,
        status: true,
        tableId: true,
        session: { select: { shiftId: true } },
        table: { select: { venueId: true } },
      },
    });

    if (!call) throw new HttpError(404, "CALL_NOT_FOUND", "Call not found");
    if (call.table.venueId !== venueId) throw new HttpError(404, "CALL_NOT_FOUND", "Call not found");
    if (!allowedTypes.includes(call.type)) throw new HttpError(404, "CALL_NOT_FOUND", "Call not found");

    // A call only moves forward: NEW → ACKED → DONE. A repeated tap is a no-op.
    if (call.status === status) {
      res.json({ ok: true });
      return;
    }
    if (call.status === "DONE" || status === "NEW") {
      throw new HttpError(409, "CALL_STATUS_INVALID", "A call cannot go back");
    }

    // One guarded write, so of two staff tapping at once only one moves it.
    const moved = await prisma.staffCall.updateMany({
      where: { id: call.id, status: call.status },
      data: { status },
    });
    if (moved.count === 0) {
      res.json({ ok: true });
      return;
    }

    emitGuestEvent(call.tableId, "call-status");
    emitStaffEvent(venueId, { kind: "DATA_CHANGED" });

    // Staff took the request (NEW → ACKED / DONE): the guest sees "on the way"
    // or "being handled" on the lock screen. Exactly once per call.
    if (call.status === "NEW") {
      void notifyGuestCallUpdated(call.id).catch((e) => {
        console.warn("guest push notifyGuestCallUpdated failed", e);
      });
    }

    res.json({ ok: true });
  })
);

// PAYMENTS
const ConfirmPaymentSchema = z.object({
  // What the waiter saw on the table screen (pendingPayment.dueCzk, .method,
  // .sessionId). Each one sent must still be the bill's, or nothing is
  // confirmed; an omitted one is not checked (apps opened before it existed).
  expectedDueCzk: z.number().int().min(0).optional(),
  expectedMethod: z.enum(["CARD", "CASH"]).optional(),
  expectedPayerSessionId: z.string().max(64).nullable().optional(),
});

/**
 * Under the table's row lock: end every open session of the table in this
 * shift once nothing is owed and no bill is waiting (`requirePayment`: and a
 * bill was paid — the close that follows a payment). Its guests' bill and
 * help calls end with it. Returns the ended session ids ([] — none was
 * open), or null while the bill is still open.
 */
async function closeOpenSessions(
  tx: Prisma.TransactionClient,
  params: { tableId: number; shiftId: string; requirePayment: boolean; endedAt: Date }
): Promise<string[] | null> {
  const { tableId, shiftId } = params;
  const open = await tx.guestSession.findMany({
    where: { tableId, shiftId, endedAt: null },
    orderBy: { startedAt: "desc" },
    select: { id: true },
  });
  if (open.length === 0) return [];

  const [bill, waiting] = await Promise.all([
    loadTableBill(tx, { tableId, shiftId }),
    tx.paymentRequest.count({ where: pendingBillWhere(tableId, shiftId) }),
  ]);
  if (bill.lines.length > 0 || waiting > 0) return null;
  if (params.requirePayment && bill.payments.length === 0) return null;

  const ids = open.map((session) => session.id);
  await tx.guestSession.updateMany({ where: { id: { in: ids }, endedAt: null }, data: { endedAt: params.endedAt } });
  await tx.staffCall.updateMany({
    where: { tableId, type: { in: ["BILL", "HELP"] }, status: { in: ["NEW", "ACKED"] }, session: { shiftId } },
    data: { status: "DONE" },
  });
  return ids;
}

type ConfirmBillParams = {
  id: string;
  venueId: number;
  shiftId: string;
  staffId: string;
  /** What the waiter saw: a bill that is anything else now is refused. */
  expectedDueCzk?: number;
  expectedMethod?: "CARD" | "CASH";
  expectedPayerSessionId?: string | null;
};

/**
 * The money is in: a PENDING bill becomes CONFIRMED, the payer's cashback
 * comes off it (if asked) and 10% of what was paid is credited to them. The
 * whole table paid → the visit is over: its sessions end with it. Runs in the
 * caller's transaction — every write of it commits, or none.
 */
async function confirmBill(tx: Prisma.TransactionClient, params: ConfirmBillParams) {
  const { id, venueId, shiftId, staffId } = params;
  // Lock order (as everywhere a bill is written): the table row, the shift,
  // then the bill. A re-issue of this bill, a second confirm or a move of
  // lines off / onto this table waits here and then sees what this one committed.
  const head = await tx.paymentRequest.findUnique({
    where: { id },
    select: { tableId: true, table: { select: { venueId: true } } },
  });
  if (!head || head.table.venueId !== venueId) {
    throw new HttpError(404, "PAYMENT_NOT_FOUND", "Payment request not found");
  }
  await tx.$queryRaw`SELECT id FROM "Table" WHERE id = ${head.tableId} FOR NO KEY UPDATE`;
  // A shift being closed waits for this payment (its report counts it), or
  // this payment finds it closed.
  await lockOpenShift(tx, shiftId, SHIFT_CLOSED_TEXT);
  await tx.$queryRaw`SELECT id FROM "PaymentRequest" WHERE id = ${id} FOR UPDATE`;

  // Re-read inside the lock.
  const pr = await tx.paymentRequest.findUnique({
    where: { id },
    select: {
      id: true,
      status: true,
      sessionId: true,
      tableId: true,
      method: true,
      billTotalCzk: true,
      tipCzk: true,
      itemsJson: true,
      useLoyalty: true,
      table: { select: { venueId: true } },
      session: { select: { shiftId: true, userId: true } },
    },
  });

  if (!pr || pr.table.venueId !== venueId) throw new HttpError(404, "PAYMENT_NOT_FOUND", "Payment request not found");
  if (pr.status !== "PENDING") {
    throw new HttpError(409, "PAYMENT_NOT_PENDING", "Payment request is not pending");
  }
  // A bill of an earlier shift is never confirmed into this one.
  if (pr.session.shiftId !== shiftId) {
    throw new HttpError(409, "PAYMENT_WRONG_SHIFT", "Счёт относится к другой смене");
  }
  // The guest switched card ↔ cash, or the bill went to another payer, since
  // the waiter's screen was loaded.
  if (
    (params.expectedMethod !== undefined && params.expectedMethod !== pr.method) ||
    (!!params.expectedPayerSessionId && params.expectedPayerSessionId !== pr.sessionId)
  ) {
    throw new HttpError(409, "BILL_CHANGED", BILL_CHANGED_TEXT);
  }

  const selectedItems = parsePaymentItemsJson(pr.itemsJson);

  // Never collect a line twice: every line of this bill must still be
  // unpaid (ordered − already confirmed in this shift), and still this table's.
  const stale = await staleBillLines(tx, { tableId: pr.tableId, shiftId, lines: selectedItems });
  if (stale === "changed") {
    throw new HttpError(409, "ITEM_CHANGED", "Позиции счёта изменились — отмените счёт и выставьте заново");
  }
  if (stale === "paid") {
    throw new HttpError(409, "ITEM_ALREADY_PAID", "Часть счёта уже оплачена — отмените счёт и выставьте заново");
  }
  const userId = pr.session.userId;
  const now = new Date();

  // The payer's cashback rows stay locked to the end: two confirmations (the
  // same guest settling at two tables at once) or an admin write-off never
  // spend the same balance.
  const cashbackRows = userId ? await lockCashback(tx, userId, venueId) : [];
  const { billTotalCzk, loyaltyAppliedCzk, amountCzk, tipCzk, dueCzk } = billDue({
    billTotalCzk: billTotalOf(pr),
    useLoyalty: pr.useLoyalty,
    availableCashbackCzk: summarizeLoyalty(cashbackRows, now).availableCzk,
    tipCzk: pr.tipCzk,
  });

  // The waiter collected what the table screen showed; if the bill (lines,
  // tip, the guest's cashback) changed since, nothing is confirmed.
  if (params.expectedDueCzk !== undefined && params.expectedDueCzk !== dueCzk) {
    throw new HttpError(409, "BILL_CHANGED", BILL_CHANGED_TEXT);
  }

  // Guarded write against a double confirm (two taps, two phones): only the
  // transaction that flips PENDING → CONFIRMED goes on to the cashback.
  const guard = await tx.paymentRequest.updateMany({
    where: { id: pr.id, status: "PENDING" },
    data: {
      status: "CONFIRMED",
      confirmedAt: now,
      confirmedByStaffId: staffId,
      loyaltyAppliedCzk,
    },
  });
  if (guard.count !== 1) {
    throw new HttpError(409, "PAYMENT_NOT_PENDING", "Payment request is not pending");
  }

  const updated = await tx.paymentRequest.findUniqueOrThrow({ where: { id: pr.id } });

  // The tip is stored with the payment for receipts and reports, outside amountCzk.
  const confirmation = await tx.paymentConfirmation.create({
    data: {
      paymentRequestId: pr.id,
      venueId,
      staffId,
      userId,
      method: pr.method,
      billTotalCzk,
      amountCzk,
      loyaltyAppliedCzk,
      tipCzk,
      itemsJson: selectedItems,
    },
  });

  if (loyaltyAppliedCzk > 0) {
    await spendCashback(tx, cashbackRows, loyaltyAppliedCzk, { now, confirmationId: confirmation.id });
  }

  const earned = userId ? cashbackFor(amountCzk) : 0;
  const loyalty =
    userId && earned > 0
      ? await tx.loyaltyTransaction.create({
          data: {
            venueId,
            userId,
            staffId,
            paymentConfirmationId: confirmation.id,
            baseAmountCzk: amountCzk,
            cashbackCzk: earned,
            // Usable from the next day.
            availableAt: nextPragueMidnight(now),
          },
        })
      : null;

  // Strict close: the whole table paid ends the visit in this same commit.
  const closed = await closeOpenSessions(tx, {
    tableId: pr.tableId,
    shiftId,
    requirePayment: true,
    endedAt: now,
  });

  return { updated, confirmation, loyalty, loyaltyAppliedCzk, tableClosed: !!closed?.length };
}

/**
 * After the commit. The whole table paid closed it (confirmBill): a guest who
 * wants more scans the QR again and starts a new bill. A part of the bill paid
 * (split between people) leaves the table open until the rest is paid.
 */
function announceBillConfirmed(venueId: number, paymentId: string, tableId: number, tableClosed: boolean) {
  emitGuestEvent(tableId, tableClosed ? "session-ended" : "payment-confirmed");
  emitStaffEvent(venueId, { kind: "DATA_CHANGED" });

  void notifyGuestPayment(paymentId, "confirmed").catch((e) => {
    console.warn("guest push notifyGuestPayment(confirmed) failed", e);
  });
}

staffDashboardRouter.post(
  "/payments/:id/confirm",
  validate(ConfirmPaymentSchema),
  asyncHandler(async (req, res) => {
    const venueId = req.staff!.venueId;
    requirePayments(req.staff!.role);
    const shift = await getOpenShiftOrThrow(venueId);

    const { id } = IdParamSchema.parse(req.params);
    const body = req.body as z.infer<typeof ConfirmPaymentSchema>;

    const { tableClosed, ...result } = await prisma.$transaction(
      (tx) => confirmBill(tx, { ...body, id, venueId, shiftId: shift.id, staffId: req.staff!.staffId }),
      { timeout: 15000, maxWait: 5000 }
    );
    announceBillConfirmed(venueId, id, result.updated.tableId, tableClosed);

    res.json({ ok: true, ...result, tableClosed });
  })
);

staffDashboardRouter.post(
  "/payments/:id/cancel",
  asyncHandler(async (req, res) => {
    const venueId = req.staff!.venueId;
    requirePayments(req.staff!.role);
    await getOpenShiftOrThrow(venueId);

    const { id } = IdParamSchema.parse(req.params);

    const payment = await prisma.paymentRequest.findUnique({
      where: { id },
      select: { id: true, table: { select: { venueId: true } } },
    });
    if (!payment || payment.table.venueId !== venueId) {
      throw new HttpError(404, "PAYMENT_NOT_FOUND", "Payment request not found");
    }

    // Guarded write: a bill confirmed a moment ago is never turned into "cancelled".
    const cancelled = await prisma.paymentRequest.updateMany({
      where: { id: payment.id, status: "PENDING" },
      data: {
        status: "CANCELLED",
        loyaltyAppliedCzk: 0,
      },
    });
    if (cancelled.count === 0) {
      throw new HttpError(409, "PAYMENT_NOT_PENDING", "Payment request is not pending");
    }
    const updated = await prisma.paymentRequest.findUniqueOrThrow({ where: { id: payment.id } });

    emitGuestEvent(updated.tableId, "payment-cancelled");
    emitStaffEvent(venueId, { kind: "DATA_CHANGED" });

    void notifyGuestPayment(payment.id, "cancelled").catch((e) => {
      console.warn("guest push notifyGuestPayment(cancelled) failed", e);
    });

    res.json({ ok: true, paymentRequest: updated });
  })
);
