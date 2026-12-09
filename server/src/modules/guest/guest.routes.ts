import { Router, type Request } from "express";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma } from "../../db/prisma";
import { asyncHandler } from "../../utils/asyncHandler";
import { HttpError } from "../../utils/httpError";
import { validate } from "../../middleware/validate";
import { rateLimit } from "../../middleware/rateLimit";
import {
  bindCookieUser,
  clearGuestSessionCookie,
  guestSessionAuth,
  guestSessionSelect,
  guestTableSelect,
  issueGuestSessionCookie,
  lookupGuestSession,
  type GuestSessionRow,
} from "../../middleware/auth/guestSession";
import { findCookieUser } from "../../middleware/auth/userCookie";
import { CASHBACK_PERCENT, summarizeLoyalty } from "../../utils/loyalty";
import { latestLegacyPaymentCutoff, paidQtyByOrderItemId, parsePaymentItemsJson } from "../payments/paymentAllocation";
import { getGuestSessionClosureState, paymentConfirmedAt } from "./sessionExpiry";
import {
  buildInternalTableCode,
  venueCandidateSlugs,
  publicTableCode,
  publicVenueSlug,
  venueNameBySlug,
  venueShortNameBySlug,
} from "../../config/venues";
import { branchTables, normalizeTableSlugInput } from "../../config/tables";
import { addGuestClient } from "./guestEvents";
import { guestPushRouter } from "./guestPush.routes";
import { attachSessionToActiveShiftIfNeeded, getOpenShift } from "../staff/shiftCache";
import { emitStaffEvent } from "../staff/staffEvents";
import { requireActiveVenue } from "../../utils/venue";

export const guestRouter = Router();

// Web-push subscriptions of registered guests (order / call / payment updates).
guestRouter.use("/push", guestPushRouter);

// Realtime channel (Server-Sent Events) for the guest. While the cart/call
// screen is open it keeps this connection and gets "refresh now" pings the
// instant staff change an order/payment/call — no polling delay, no reload.
guestRouter.get(
  "/events",
  guestSessionAuth,
  (req, res) => {
    const session = req.guestSession!;

    res.status(200);
    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders?.();

    res.write("retry: 3000\n\n");
    res.write(`event: ready\ndata: ${JSON.stringify({ at: Date.now() })}\n\n`);

    const remove = addGuestClient(session.tableId, session.id, res);
    req.on("close", () => {
      remove();
      res.end();
    });
  }
);

const CreateSessionSchema = z.object({
  tableCode: z.string().min(1).max(64),
  venueSlug: z.string().min(1).max(64).optional(),
});

// Anyone can open a table — its QR code hangs on it. Counted per address and
// generous: the whole room shares the venue Wi-Fi (and the site's proxy), and
// a party of twenty scans at once.
const openSessionLimiter = rateLimit({
  windowMs: 15 * 60_000,
  max: 600,
  keyPrefix: "guest-session",
  message: "Too many attempts. Please wait a few minutes.",
});

// A table this full of open visits is being flooded (a script opening it
// again and again): the oldest visits nobody uses make room for a new one.
const MAX_OPEN_SESSIONS_PER_TABLE = 30;

function requestVenueSlug(req: Request) {
  return String(req.headers["x-venue-slug"] ?? req.body?.venueSlug ?? req.query?.venueSlug ?? "").trim();
}

async function resolveTableByCode(rawTableCode: string, rawVenueSlug: string) {
  const venue = await requireActiveVenue(rawVenueSlug);
  const parsed = normalizeTableSlugInput(rawTableCode);
  if (!parsed) return null;

  const venueSlugs = venueCandidateSlugs(venue.slug);
  const exactCodes = Array.from(new Set(parsed.legacyCodeCandidates.flatMap((code) => [
    code,
    ...venueSlugs.map((slug) => buildInternalTableCode(slug, code)),
  ])));

  const existing = await prisma.table.findFirst({
    where: {
      venueId: venue.id,
      OR: [
        { slug: { in: parsed.slugCandidates } },
        ...(exactCodes.length ? [{ code: { in: exactCodes } }] : []),
      ],
    },
    select: guestTableSelect,
  });
  if (existing) return existing;

  const branchTable = branchTables(venue.slug).find((table) => parsed.slugCandidates.includes(table.slug));
  if (!branchTable) return null;

  const internalCode = buildInternalTableCode(
    venue.slug,
    branchTable.legacyCode ?? branchTable.slug.toUpperCase()
  );

  return prisma.table.upsert({
    where: { code: internalCode },
    update: {
      venueId: venue.id,
      label: branchTable.displayName,
      displayName: branchTable.displayName,
      slug: branchTable.slug,
    },
    create: {
      venueId: venue.id,
      code: internalCode,
      label: branchTable.displayName,
      displayName: branchTable.displayName,
      slug: branchTable.slug,
    },
    select: guestTableSelect,
  });
}

/**
 * A guest leaves a table (scans another table's QR). Their session there ends
 * only when nothing is owed at that table — the rule staff close a table by.
 * Otherwise it stays open and the table keeps showing as busy with its bill
 * until it is settled. Ending it anyway made the table look free with unpaid
 * lines on it, and the next guests' first order pulled those lines into their
 * bill (a staff order appends to the table's open order).
 * Decided under the table's row lock, as every close: an order sent to that
 * table at the same moment lands either before the check or after the close.
 */
async function endSessionIfSettled(sessionId: string) {
  const endedAtVenue = await prisma.$transaction(async (tx) => {
    const row = await tx.guestSession.findUnique({
      where: { id: sessionId },
      select: { tableId: true, endedAt: true, table: { select: { venueId: true } } },
    });
    if (!row || row.endedAt) return null;
    await tx.$queryRaw`SELECT id FROM "Table" WHERE id = ${row.tableId} FOR NO KEY UPDATE`;
    const closure = await getGuestSessionClosureState(sessionId, undefined, tx);
    if ("missing" in closure || "ended" in closure || !closure.eligible) return null;
    const ended = await tx.guestSession.updateMany({
      where: { id: sessionId, endedAt: null },
      data: { endedAt: new Date() },
    });
    return ended.count > 0 ? row.table.venueId : null;
  });
  // The table may be free now.
  if (endedAtVenue !== null) emitStaffEvent(endedAtVenue, { kind: "DATA_CHANGED" });
}

/**
 * Past the cap, visits at the table that nobody uses (no account, no order,
 * no call, no bill) end before a new one opens — just enough to get below it.
 * First those outside the open shift (left from a scan while no shift was
 * open), then the NEWEST of the shift: a flood of scans ends its own visits,
 * while a table staff opened («Открыть стол») and the guests already reading
 * the menu stay. Under the table's row lock, so a staff order to such a visit
 * lands first and keeps it.
 */
async function makeRoomAtTable(table: { id: number; venueId: number }, openShiftId: string | null) {
  const open = await prisma.guestSession.count({ where: { tableId: table.id, endedAt: null } });
  if (open < MAX_OPEN_SESSIONS_PER_TABLE) return;

  const endedCount = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Table" WHERE id = ${table.id} FOR NO KEY UPDATE`;
    // Counted again under the lock: another scan may have made room already.
    const stillOpen = await tx.guestSession.count({ where: { tableId: table.id, endedAt: null } });
    const excess = stillOpen - MAX_OPEN_SESSIONS_PER_TABLE + 1;
    if (excess <= 0) return 0;

    const unused = {
      tableId: table.id,
      endedAt: null,
      userId: null,
      orders: { none: {} },
      calls: { none: {} },
      payments: { none: {} },
    } satisfies Prisma.GuestSessionWhereInput;
    const outsideShift = await tx.guestSession.findMany({
      where: openShiftId ? { ...unused, OR: [{ shiftId: null }, { shiftId: { not: openShiftId } }] } : unused,
      orderBy: { startedAt: "asc" },
      take: excess,
      select: { id: true },
    });
    const newestInShift =
      openShiftId && outsideShift.length < excess
        ? await tx.guestSession.findMany({
            where: { ...unused, shiftId: openShiftId },
            orderBy: { startedAt: "desc" },
            take: excess - outsideShift.length,
            select: { id: true },
          })
        : [];

    const ids = [...outsideShift, ...newestInShift].map((session) => session.id);
    if (ids.length === 0) return 0;
    const ended = await tx.guestSession.updateMany({
      where: { id: { in: ids }, endedAt: null },
      data: { endedAt: new Date() },
    });
    return ended.count;
  });
  // The staff table list may have lost a guest.
  if (endedCount > 0) emitStaffEvent(table.venueId, { kind: "DATA_CHANGED" });
}

type ShiftRef = { id: string; openedAt: Date } | null;

/**
 * The visit's shift as the app is sent it. An open visit belongs to the open
 * shift (closing a shift ends its visits), so it comes from the shift the
 * caller already has or the cached open shift — not one more query per call.
 */
async function visitShift(session: GuestSessionRow, openShift?: ShiftRef): Promise<ShiftRef> {
  if (!session.shiftId) return null;
  if (openShift?.id === session.shiftId) return openShift;
  const cached = await getOpenShift(session.table.venueId);
  if (cached?.id === session.shiftId) return { id: cached.id, openedAt: cached.openedAt };
  return prisma.shift.findUnique({ where: { id: session.shiftId }, select: { id: true, openedAt: true } });
}

function toGuestSessionResponse(session: GuestSessionRow, shift: ShiftRef) {
  const { table } = session;
  const publicCode = table.displayName ?? table.label ?? publicTableCode(table.code);
  return {
    id: session.id,
    table: {
      id: table.id,
      code: publicCode,
      label: table.displayName ?? table.label,
      displayName: publicCode,
      slug: table.slug ?? publicCode.toLowerCase().replace(/\s+/g, "-").replace(/\./g, "-"),
    },
    venue: {
      id: table.venueId,
      slug: publicVenueSlug(table.venue.slug),
      name: venueNameBySlug(table.venue.slug),
      shortName: venueShortNameBySlug(table.venue.slug),
    },
    shift,
    startedAt: session.startedAt,
  };
}

guestRouter.post(
  "/session",
  openSessionLimiter,
  validate(CreateSessionSchema),
  asyncHandler(async (req, res) => {
    const body = req.body as z.infer<typeof CreateSessionSchema>;
    const table = await resolveTableByCode(body.tableCode, body.venueSlug ?? requestVenueSlug(req));
    if (!table) {
      throw new HttpError(404, "TABLE_NOT_FOUND", "Table not found");
    }

    const shift = await prisma.shift.findFirst({
      where: { venueId: table.venueId, status: "OPEN" },
      orderBy: { openedAt: "desc" },
      select: { id: true, openedAt: true },
    });

    // The visit this phone is on (any venue: the table decides).
    const previous = await lookupGuestSession(req, "");
    if (previous.kind === "ok") {
      // The same table scanned again continues the visit.
      if (previous.session.tableId === table.id) {
        let { session } = await bindCookieUser(req, previous.session);
        if (!session.shiftId && shift) {
          session = await prisma.guestSession.update({
            where: { id: session.id },
            data: { shiftId: shift.id },
            select: guestSessionSelect,
          });
        }
        const sessionShiftRef = await visitShift(session, shift);
        issueGuestSessionCookie(res, session.id);
        return res.json({ ok: true, session: toGuestSessionResponse(session, sessionShiftRef), reused: true });
      }
      await endSessionIfSettled(previous.session.id);
    }

    const signedIn = await findCookieUser(req, (id) =>
      prisma.user.findUnique({ where: { id }, select: { id: true, sessionVersion: true } })
    );
    await makeRoomAtTable(table, shift?.id ?? null);
    const session = await prisma.guestSession.create({
      data: {
        tableId: table.id,
        shiftId: shift?.id ?? null,
        userId: signedIn?.user.id ?? null,
      },
      select: guestSessionSelect,
    });

    issueGuestSessionCookie(res, session.id);
    res.json({ ok: true, session: toGuestSessionResponse(session, shift), reused: false });
  })
);

guestRouter.get(
  "/me",
  asyncHandler(async (req, res) => {
    const lookup = await lookupGuestSession(req, requestVenueSlug(req));
    if (lookup.kind === "bad-venue") throw new HttpError(400, "INVALID_BRANCH", "Invalid branch");
    if (lookup.kind !== "ok") {
      // An ended visit, or one in another venue than the app shows: the cookie goes.
      if (lookup.kind === "ended" || lookup.kind === "other-venue") clearGuestSessionCookie(res);
      return res.json({ ok: false, session: null, expired: lookup.kind === "ended" });
    }

    const { session } = await bindCookieUser(req, lookup.session);
    res.json({ ok: true, session: toGuestSessionResponse(session, await visitShift(session)) });
  })
);

guestRouter.get(
  "/feed",
  guestSessionAuth,
  asyncHandler(async (req, res) => {
    const session = req.guestSession!;
    // The bill is table-wide within the shift. Without a shift (none open
    // yet) only this session's own rows count — never the table's whole
    // history from earlier shifts.
    // (A session with a shift is in the open one: closing a shift ends its sessions.)
    const shiftId = session.shiftId ?? (await attachSessionToActiveShiftIfNeeded(session.id)).shiftId;
    const feedScope = shiftId ? { session: { shiftId } } : { sessionId: session.id };

    const [orders, calls, payments, loyaltyTransactions, orderRequest] = await Promise.all([
      prisma.order.findMany({
        where: { tableId: session.tableId, ...feedScope },
        orderBy: { createdAt: "desc" },
        select: {
          id: true,
          status: true,
          comment: true,
          createdAt: true,
          updatedAt: true,
          items: {
            select: {
              id: true,
              qty: true,
              comment: true,
              priceCzk: true,
              menuItem: {
                select: { id: true, name: true, nameCs: true },
              },
            },
          },
        },
      }),
      prisma.staffCall.findMany({
        where: { sessionId: session.id },
        orderBy: { createdAt: "desc" },
        select: {
          id: true,
          type: true,
          message: true,
          status: true,
          createdAt: true,
          updatedAt: true,
        },
      }),
      prisma.paymentRequest.findMany({
        where: { tableId: session.tableId, ...feedScope },
        orderBy: { createdAt: "desc" },
        select: {
          id: true,
          method: true,
          useLoyalty: true,
          status: true,
          createdAt: true,
          confirmedAt: true,
          billTotalCzk: true,
          loyaltyAppliedCzk: true,
          tipCzk: true,
          itemsJson: true,
          session: { select: { id: true, userId: true } },
          confirmation: {
            select: { amountCzk: true, billTotalCzk: true, loyaltyAppliedCzk: true, tipCzk: true, itemsJson: true, createdAt: true },
          },
        },
      }),
      session.userId
        ? prisma.loyaltyTransaction.findMany({
            where: { userId: session.userId, venueId: session.table.venueId },
            select: { cashbackCzk: true, redeemedAmountCzk: true, availableAt: true, createdAt: true },
          })
        : Promise.resolve([]),
      prisma.staffCall.findFirst({
        where: {
          tableId: session.tableId,
          // Tapping "call the waiter" in the menu IS the request to order —
          // that is what staff pick up in their Orders tab.
          type: "WAITER",
          status: { in: ["NEW", "ACKED"] },
          ...feedScope,
        },
        orderBy: { createdAt: "desc" },
        select: { id: true, status: true, createdAt: true, updatedAt: true },
      }),
    ]);

    // What is still owed of each order: free lines (a side punched to a dish,
    // 0 Kč) and what confirmed bills paid are left out. A cancelled order
    // stays in the list — the guest's phone tells them it was cancelled.
    const legacyCutoff = latestLegacyPaymentCutoff(payments);
    const paidQtyMap = paidQtyByOrderItemId(payments);
    const feedOrders = orders
      .filter((order) => !legacyCutoff || order.createdAt.getTime() > legacyCutoff)
      .map((order) => {
        const items = order.items.flatMap((item) => {
          if (item.priceCzk <= 0) return [];
          const qty = Math.max(item.qty - (paidQtyMap.get(item.id) ?? 0), 0);
          if (qty <= 0) return [];
          return [{
            id: item.id,
            qty,
            comment: item.comment,
            priceCzk: item.priceCzk,
            totalCzk: item.priceCzk * qty,
            menuItem: item.menuItem,
          }];
        });
        return {
          id: order.id,
          status: order.status,
          comment: order.comment,
          createdAt: order.createdAt,
          updatedAt: order.updatedAt,
          totalCzk: items.reduce((sum, item) => sum + item.totalCzk, 0),
          items,
        };
      })
      .filter((order) => order.items.length > 0);

    const isMine = (payment: (typeof payments)[number]) =>
      session.userId ? payment.session.userId === session.userId : payment.session.id === session.id;

    const feedPayments = payments
      // Shared-table privacy: everyone at the table can SEE that another guest
      // has an in-flight payment (so they don't double-pay), but the bill
      // contents and amounts of someone else's split stay private to them.
      .filter((payment) => payment.status === "PENDING" || isMine(payment))
      .map((payment) => {
        const shared = {
          id: payment.id,
          method: payment.method,
          status: payment.status,
          createdAt: payment.createdAt,
          confirmedAt: payment.confirmedAt,
        };
        if (!isMine(payment)) {
          return {
            ...shared,
            isMine: false,
            useLoyalty: false,
            billTotalCzk: null,
            amountCzk: null,
            loyaltyAppliedCzk: 0,
            tipCzk: 0,
            items: [],
          };
        }
        const confirmation = payment.confirmation;
        return {
          ...shared,
          isMine: true,
          useLoyalty: payment.useLoyalty,
          billTotalCzk: confirmation?.billTotalCzk ?? payment.billTotalCzk,
          amountCzk: confirmation?.amountCzk ?? null,
          loyaltyAppliedCzk: confirmation?.loyaltyAppliedCzk ?? payment.loyaltyAppliedCzk,
          tipCzk: confirmation?.tipCzk ?? payment.tipCzk,
          items: parsePaymentItemsJson(confirmation?.itemsJson ?? payment.itemsJson),
        };
      });

    const orderedTotalCzk = feedOrders
      .filter((order) => order.status !== "CANCELLED")
      .reduce((sum, order) => sum + order.totalCzk, 0);

    // The whole table bill is settled: a payment confirmed during this visit,
    // nothing pending, nothing left to pay.
    // Only a bill paid during THIS visit: an earlier party's payment at the
    // table (same shift) made a new guest's phone say «paid» when they left.
    const anyConfirmedPayment = payments.some(
      (p) => p.status === "CONFIRMED" && paymentConfirmedAt(p).getTime() >= session.startedAt.getTime()
    );
    const anyPendingPayment = payments.some((p) => p.status === "PENDING");
    const billFullyPaid = anyConfirmedPayment && !anyPendingPayment && orderedTotalCzk === 0;

    const loyalty = summarizeLoyalty(loyaltyTransactions);

    res.json({
      ok: true,
      currentSessionId: session.id,
      totals: {
        orderedTotalCzk,
        // Settled bills are already off the orders above: what is left is due.
        dueCzk: orderedTotalCzk,
      },
      loyalty: {
        availableCzk: loyalty.availableCzk,
        pendingCzk: loyalty.pendingCzk,
        nextAvailableAt: loyalty.nextAvailableAt,
        cashbackPercent: CASHBACK_PERCENT,
      },
      closure: {
        billFullyPaid,
      },
      orderRequest,
      orders: feedOrders,
      calls,
      payments: feedPayments,
    });
  })
);
