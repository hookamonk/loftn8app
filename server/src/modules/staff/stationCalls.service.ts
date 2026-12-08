import type { MenuSection, StaffRole } from "@prisma/client";
import { prisma } from "../../db/prisma";
import { HttpError } from "../../utils/httpError";
import { publicVenueSlug } from "../../config/venues";
import { emitStaffEvent } from "./staffEvents";
import { pushToVenueRoles } from "./push.service";
import { isStationRole, stationSectionsOfRole } from "./roles";

/**
 * «Позвать официанта» from a station tablet (kitchen, bar). Every waiter and the
 * manager on shift hear it (live channel + lock-screen push, like a guest's
 * call). Whoever goes taps «Иду» — the call is closed for everybody and the
 * station sees that someone is coming.
 */

export const CALLED_BY: Record<MenuSection, { who: string; where: string }> = {
  DISHES: { who: "Кухня", where: "на кухню" },
  DRINKS: { who: "Бар", where: "к бару" },
  HOOKAH: { who: "Кальянная", where: "в кальянную" },
};

const ANSWER_ROLES: StaffRole[] = ["WAITER", "MANAGER"];
// A second tap within this time is the same call (a double tap, not a new one).
const SAME_CALL_MS = 10_000;
// How long the station keeps showing «Официант идёт».
const ACK_VISIBLE_MS = 3 * 60_000;

export const stationCallTag = (id: string) => `station_call:${id}`;

function stationOf(role: StaffRole): MenuSection {
  if (!isStationRole(role)) throw new HttpError(403, "FORBIDDEN", "Только для экрана станции");
  return stationSectionsOfRole(role)[0];
}

// Second key of the per-(venue, station) advisory lock below.
const STATION_LOCK_KEY: Record<MenuSection, number> = { DISHES: 1, DRINKS: 2, HOOKAH: 3 };

export async function callWaiter(ctx: { venueId: number; shiftId: string; staffId: string; role: StaffRole }) {
  const station = stationOf(ctx.role);

  // "Is there a call from the last 10 s → else create one" under a lock on
  // (venue, station): a double tap that reaches the server twice at once is
  // still one call, never two.
  const outcome = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${ctx.venueId}::int, ${STATION_LOCK_KEY[station]}::int)`;

    const last = await tx.stationCall.findFirst({
      where: { venueId: ctx.venueId, shiftId: ctx.shiftId, station },
      orderBy: { createdAt: "desc" },
      select: { id: true, createdAt: true, ackedAt: true },
    });
    if (last && !last.ackedAt && Date.now() - last.createdAt.getTime() < SAME_CALL_MS) {
      return { same: true as const, id: last.id };
    }

    const created = await tx.stationCall.create({
      data: { venueId: ctx.venueId, shiftId: ctx.shiftId, station, createdById: ctx.staffId },
      select: { id: true },
    });
    return { same: false as const, id: created.id, repeated: !!last && !last.ackedAt };
  });
  if (outcome.same) return { id: outcome.id, repeated: false };
  const call = { id: outcome.id };

  const venue = await prisma.venue.findUnique({ where: { id: ctx.venueId }, select: { slug: true } });
  const { who, where } = CALLED_BY[station];
  const tag = stationCallTag(call.id);
  emitStaffEvent(ctx.venueId, { kind: "CALL_CREATED", tableCode: who, tag, roles: ANSWER_ROLES });
  emitStaffEvent(ctx.venueId, { kind: "DATA_CHANGED" });
  void pushToVenueRoles(ctx.venueId, ANSWER_ROLES, {
    kind: "CALL_CREATED",
    title: `${who} зовёт официанта`,
    body: `Подойдите ${where}`,
    url: "/staff/calls",
    tag,
    ts: Date.now(),
    tableCode: who,
    venueId: ctx.venueId,
    venueSlug: venue ? publicVenueSlug(venue.slug) : undefined,
    vibrate: [320, 140, 320, 140, 420],
  }).catch((e) => console.warn("push station call failed", e));

  return { id: call.id, repeated: outcome.repeated };
}

/** What the station shows on its button: called and waiting / someone is coming. */
export async function stationCallState(venueId: number, shiftId: string, role: StaffRole) {
  if (!isStationRole(role)) return null;
  const station = stationOf(role);
  const last = await prisma.stationCall.findFirst({
    where: { venueId, shiftId, station },
    orderBy: { createdAt: "desc" },
    select: { createdAt: true, ackedAt: true, ackedById: true },
  });
  if (!last) return null;
  if (!last.ackedAt) {
    const open = await prisma.stationCall.findFirst({
      where: { venueId, shiftId, station, ackedAt: null },
      orderBy: { createdAt: "asc" },
      select: { createdAt: true },
    });
    return { waitingSince: (open ?? last).createdAt, comingRole: null as StaffRole | null, comingAt: null as Date | null };
  }
  if (Date.now() - last.ackedAt.getTime() > ACK_VISIBLE_MS) return null;
  const by = last.ackedById
    ? await prisma.staffUser.findUnique({ where: { id: last.ackedById }, select: { role: true } })
    : null;
  return { waitingSince: null, comingRole: by?.role ?? null, comingAt: last.ackedAt };
}

/** Waiters / manager: open calls, one per station (the oldest wait first). */
export async function openStationCalls(venueId: number, shiftId: string) {
  const open = await prisma.stationCall.findMany({
    where: { venueId, shiftId, ackedAt: null },
    orderBy: { createdAt: "asc" },
    select: { id: true, station: true, createdAt: true },
  });
  const byStation = new Map<MenuSection, { station: MenuSection; who: string; since: Date; count: number; lastId: string }>();
  for (const call of open) {
    const row = byStation.get(call.station);
    if (row) {
      row.count += 1;
      row.lastId = call.id;
    } else {
      byStation.set(call.station, { station: call.station, who: CALLED_BY[call.station].who, since: call.createdAt, count: 1, lastId: call.id });
    }
  }
  return Array.from(byStation.values());
}

/** «Иду»: closes the station's open calls for everybody. */
export async function ackStationCalls(ctx: { venueId: number; shiftId: string; staffId: string; role: StaffRole }, station: MenuSection) {
  if (!ANSWER_ROLES.includes(ctx.role) && ctx.role !== "ADMIN") {
    throw new HttpError(403, "FORBIDDEN", "Только официант или менеджер");
  }
  const closed = await prisma.stationCall.updateMany({
    where: { venueId: ctx.venueId, shiftId: ctx.shiftId, station, ackedAt: null },
    data: { ackedAt: new Date(), ackedById: ctx.staffId },
  });
  emitStaffEvent(ctx.venueId, { kind: "DATA_CHANGED" });
  return { closed: closed.count };
}
