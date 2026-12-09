import { Router } from "express";
import { z } from "zod";
import { prisma } from "../../db/prisma";
import { asyncHandler } from "../../utils/asyncHandler";
import { validate } from "../../middleware/validate";
import { requireStaffAuth, requireAdminOnly } from "./staff.middleware";
import { HttpError } from "../../utils/httpError";
import { startOfPragueDay, summarizeLoyalty } from "../../utils/loyalty";
import { CASHBACK_ADJUST_MAX_CZK, adjustGuestCashback, guestCashback } from "./cashbackAdjust.service";
import {
  resolveVenueSlug,
  venueNameBySlug,
  venueShortNameBySlug,
} from "../../config/venues";
import { findActiveVenue } from "../../utils/venue";

export const staffAdminRouter = Router();

staffAdminRouter.use(requireStaffAuth);
// Admin dashboard is ADMIN-only. Managers run shifts, not the business console.
staffAdminRouter.use(requireAdminOnly);

type RangeKey = "all" | "today" | "week" | "month";

function getRangeKey(raw: unknown): RangeKey {
  const v = String(raw ?? "all");
  if (v === "today" || v === "week" || v === "month") return v;
  return "all";
}

function getDateFromRange(range: RangeKey): Date | undefined {
  const now = new Date();

  // The venue's day, not the server's (Render runs in UTC).
  if (range === "today") {
    return startOfPragueDay(now);
  }

  if (range === "week") {
    return new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
  }

  if (range === "month") {
    return new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
  }

  return undefined;
}

function dateWhere(field: string, from?: Date) {
  if (!from) return {};
  return { [field]: { gte: from } };
}

type VenueScope = {
  scope: string; // "all" | internal slug
  venueIds: number[];
  venues: Array<{ id: number; slug: string }>;
};

/**
 * Resolve the `?venue=` query into a set of venue ids. Admins are cross-venue:
 * "all" (or missing) spans every active venue, otherwise it narrows to one.
 * Unlike the role dashboards, admin reads are NOT locked to the staff member's
 * own venue — the picker drives the scope.
 */
export async function resolveVenueScope(raw: unknown): Promise<VenueScope> {
  const value = String(raw ?? "all").trim().toLowerCase();

  if (!value || value === "all") {
    const venues = await prisma.venue.findMany({
      where: { isActive: true },
      orderBy: { id: "asc" },
      select: { id: true, slug: true },
    });
    return { scope: "all", venueIds: venues.map((v) => v.id), venues };
  }

  const slug = resolveVenueSlug(value);
  if (!slug) throw new HttpError(400, "INVALID_VENUE", "Invalid venue");

  const venue = await findActiveVenue(slug);
  if (!venue) throw new HttpError(404, "VENUE_NOT_FOUND", "Venue not found");

  return { scope: slug, venueIds: [venue.id], venues: [{ id: venue.id, slug: venue.slug }] };
}

// ОБЩАЯ СВОДКА — регистрации, выручка. Кросс-точечная, с разбивкой по
// точкам (чтобы при выборе «все» было видно каждую из 3 точек отдельно).
staffAdminRouter.get(
  "/summary",
  asyncHandler(async (req, res) => {
    const scope = await resolveVenueScope(req.query.venue);
    const range = getRangeKey(req.query.range);
    const from = getDateFromRange(range);
    const venueIds = scope.venueIds;

    const [
      usersCount,
      guestSessionsCount,
      registeredGuestSessionsCount,
      anonymousGuestSessionsCount,
      ordersCount,
      callsCount,
      payments,
    ] = await Promise.all([
      prisma.user.count({
        where: {
          ...dateWhere("createdAt", from),
          sessions: { some: { table: { venueId: { in: venueIds } } } },
        },
      }),
      prisma.guestSession.count({
        where: { ...dateWhere("startedAt", from), table: { venueId: { in: venueIds } } },
      }),
      prisma.guestSession.count({
        where: {
          ...dateWhere("startedAt", from),
          table: { venueId: { in: venueIds } },
          userId: { not: null },
        },
      }),
      prisma.guestSession.count({
        where: {
          ...dateWhere("startedAt", from),
          table: { venueId: { in: venueIds } },
          userId: null,
        },
      }),
      prisma.order.count({
        where: { ...dateWhere("createdAt", from), table: { venueId: { in: venueIds } } },
      }),
      prisma.staffCall.count({
        where: { ...dateWhere("createdAt", from), table: { venueId: { in: venueIds } } },
      }),
      prisma.paymentConfirmation.aggregate({
        where: { ...dateWhere("createdAt", from), venueId: { in: venueIds } },
        _count: { _all: true },
        _sum: { amountCzk: true, tipCzk: true },
      }),
    ]);

    // Per-venue breakdown so the "all venues" view shows each point separately.
    const byVenue = await Promise.all(
      scope.venues.map(async (venue) => {
        const [regCount, venueRevenue] = await Promise.all([
          prisma.user.count({
            where: {
              ...dateWhere("createdAt", from),
              sessions: { some: { table: { venueId: venue.id } } },
            },
          }),
          prisma.paymentConfirmation.aggregate({
            where: { ...dateWhere("createdAt", from), venueId: venue.id },
            _sum: { amountCzk: true },
          }),
        ]);

        return {
          venueId: venue.id,
          slug: venue.slug,
          name: venueNameBySlug(venue.slug),
          shortName: venueShortNameBySlug(venue.slug),
          usersCount: regCount,
          revenueCzk: venueRevenue._sum.amountCzk ?? 0,
        };
      })
    );

    res.json({
      ok: true,
      summary: {
        range,
        scope: scope.scope,
        usersCount,
        guestSessionsCount,
        registeredGuestSessionsCount,
        anonymousGuestSessionsCount,
        ordersCount,
        callsCount,
        paymentsCount: payments._count._all,
        totalRevenueCzk: payments._sum.amountCzk ?? 0,
        // Tips are reported separately and never mixed into revenue.
        totalTipsCzk: payments._sum.tipCzk ?? 0,
        byVenue,
      },
    });
  })
);

// ЗАРЕГИСТРИРОВАННЫЕ ГОСТИ + их доступный кэшбэк по выбранной точке (или всем).
const USERS_LIMIT = 500;

staffAdminRouter.get(
  "/users",
  asyncHandler(async (req, res) => {
    const scope = await resolveVenueScope(req.query.venue);
    const range = getRangeKey(req.query.range);
    const from = getDateFromRange(range);
    const venueIds = scope.venueIds;
    // Searched here, not in the browser: the list holds only the newest guests.
    const q = typeof req.query.q === "string" ? req.query.q.trim().slice(0, 100) : "";

    const found = await prisma.user.findMany({
      where: {
        ...dateWhere("createdAt", from),
        sessions: { some: { table: { venueId: { in: venueIds } } } },
        ...(q
          ? {
              OR: [
                { name: { contains: q, mode: "insensitive" as const } },
                { email: { contains: q, mode: "insensitive" as const } },
                { phone: { contains: q, mode: "insensitive" as const } },
              ],
            }
          : {}),
      },
      orderBy: { createdAt: "desc" },
      select: {
        id: true,
        name: true,
        phone: true,
        email: true,
        role: true,
        privacyAcceptedAt: true,
        createdAt: true,
      },
      // One more than shown: whether the list was cut off.
      take: USERS_LIMIT + 1,
    });
    const limited = found.length > USERS_LIMIT;
    const users = limited ? found.slice(0, USERS_LIMIT) : found;

    // Available cashback ("бонусы") per user across the selected venue(s). One
    // query for the whole page, summarized in memory to stay a single round-trip.
    const userIds = users.map((u) => u.id);
    const loyaltyTxns = userIds.length
      ? await prisma.loyaltyTransaction.findMany({
          where: { venueId: { in: venueIds }, userId: { in: userIds } },
          select: {
            userId: true,
            cashbackCzk: true,
            redeemedAmountCzk: true,
            availableAt: true,
            createdAt: true,
          },
        })
      : [];

    const txnsByUser = new Map<string, typeof loyaltyTxns>();
    for (const txn of loyaltyTxns) {
      const list = txnsByUser.get(txn.userId);
      if (list) list.push(txn);
      else txnsByUser.set(txn.userId, [txn]);
    }

    const usersWithBonuses = users.map((u) => {
      const summary = summarizeLoyalty(txnsByUser.get(u.id) ?? []);
      return {
        ...u,
        bonusCzk: summary.availableCzk,
        pendingBonusCzk: summary.pendingCzk,
      };
    });

    res.json({ ok: true, users: usersWithBonuses, limited });
  })
);

// КЭШБЭК ГОСТЯ ВРУЧНУЮ — начислить (с завтра) / списать (сразу). Кэшбэк копится
// по точкам, поэтому каждая операция — на одну выбранную точку.
async function oneVenue(raw: unknown) {
  const scope = await resolveVenueScope(raw);
  if (scope.scope === "all") throw new HttpError(400, "VENUE_REQUIRED", "Выберите точку");
  const venue = scope.venues[0];
  return { id: venue.id, slug: scope.scope, name: venueShortNameBySlug(venue.slug) };
}

staffAdminRouter.get(
  "/users/:id/cashback",
  asyncHandler(async (req, res) => {
    const venue = await oneVenue(req.query.venue);
    const data = await guestCashback(String(req.params.id), venue.id);
    res.setHeader("Cache-Control", "private, no-store");
    res.json({ ok: true, venue: { slug: venue.slug, name: venue.name }, ...data });
  })
);

const CashbackAdjustSchema = z.object({
  venue: z.string().trim().min(1),
  action: z.enum(["credit", "debit"]),
  amountCzk: z.number().int().min(1).max(CASHBACK_ADJUST_MAX_CZK),
  reason: z.string().trim().max(200).optional(),
  // One id per operation, the same on a retry: applied once (see cashbackAdjust.service).
  clientOpId: z.string().trim().min(8).max(64).optional(),
});

staffAdminRouter.post(
  "/users/:id/cashback",
  validate(CashbackAdjustSchema),
  asyncHandler(async (req, res) => {
    const body = req.body as z.infer<typeof CashbackAdjustSchema>;
    const venue = await oneVenue(body.venue);
    const data = await adjustGuestCashback({
      userId: String(req.params.id),
      venueId: venue.id,
      staffId: req.staff!.staffId,
      action: body.action,
      amountCzk: body.amountCzk,
      reason: body.reason,
      clientOpId: body.clientOpId,
    });
    res.json({ ok: true, venue: { slug: venue.slug, name: venue.name }, ...data });
  })
);
