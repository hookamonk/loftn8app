import type { Prisma } from "@prisma/client";
import { env } from "../../config/env";
import { prisma } from "../../db/prisma";
import { unpaidLines } from "../payments/paymentAllocation";
import { emitStaffEvent } from "../staff/staffEvents";

const SESSION_AUTO_END_AFTER_INACTIVITY_MS =
  env.GUEST_SESSION_AUTO_END_AFTER_PAYMENT_MINUTES * 60 * 1000;

// PERFORMANCE: the expiry check (a one-query pre-check, then the ~7-query
// closure sweep) runs on every authenticated guest request, and on the staff
// /tables poll for sessions at a table paid after they sat down. It is
// throttled per session: the grace period is minutes, so re-checking at most
// once per window is plenty. In-memory and bounded; the app runs as a single
// instance (a horizontally-scaled deploy would move this to Redis).
const EXPIRY_CHECK_THROTTLE_MS = 20_000;
const lastExpiryCheckAt = new Map<string, number>();

function shouldSkipExpiryCheck(sessionId: string): boolean {
  const now = Date.now();
  const last = lastExpiryCheckAt.get(sessionId);
  if (last !== undefined && now - last < EXPIRY_CHECK_THROTTLE_MS) return true;
  lastExpiryCheckAt.set(sessionId, now);
  // Bounded cleanup so the map can't grow unbounded over long uptime.
  if (lastExpiryCheckAt.size > 2000) {
    for (const [key, ts] of lastExpiryCheckAt) {
      if (now - ts > EXPIRY_CHECK_THROTTLE_MS * 3) lastExpiryCheckAt.delete(key);
    }
  }
  return false;
}

/** When a confirmed payment was confirmed (older rows may lack confirmedAt). */
export function paymentConfirmedAt(payment: {
  createdAt: Date;
  confirmedAt?: Date | null;
  confirmation?: { createdAt?: Date | null } | null;
}) {
  return new Date(payment.confirmedAt ?? payment.confirmation?.createdAt ?? payment.createdAt);
}

type SessionSnapshot = {
  id: string;
  endedAt: Date | null;
  startedAt?: Date;
  /** With both given, the pre-check below needs no lookup of the session. */
  tableId?: number;
  shiftId?: string | null;
};

/**
 * Auto-ending needs a bill confirmed during this visit (see autoEndEligible).
 * One query rules out nearly every visit — nobody has paid yet — before the
 * ~7 queries of the closure state. Rows without confirmedAt (older ones) go
 * on to the full check, so this never says "no" where the full check says yes.
 */
async function mayHavePaidDuringVisit(sessionId: string, snapshot?: SessionSnapshot) {
  let visit: { tableId: number; shiftId: string | null; startedAt: Date };
  if (snapshot?.tableId !== undefined && snapshot.shiftId !== undefined) {
    visit = { tableId: snapshot.tableId, shiftId: snapshot.shiftId, startedAt: snapshot.startedAt ?? new Date(0) };
  } else {
    const row = await prisma.guestSession.findUnique({
      where: { id: sessionId },
      select: { tableId: true, shiftId: true, startedAt: true, endedAt: true },
    });
    // Missing or ended: the full check reports it.
    if (!row || row.endedAt) return true;
    // Same start the closure state uses: the snapshot's when one is given.
    visit = { ...row, startedAt: snapshot ? snapshot.startedAt ?? new Date(0) : row.startedAt };
  }

  const payment = await prisma.paymentRequest.findFirst({
    where: {
      status: "CONFIRMED",
      ...(visit.shiftId ? { tableId: visit.tableId, session: { shiftId: visit.shiftId } } : { sessionId }),
      OR: [{ confirmedAt: { gte: visit.startedAt } }, { confirmedAt: null }],
    },
    select: { id: true },
  });
  return payment !== null;
}

/**
 * `db`: when the answer decides whether the table closes, pass the
 * transaction that holds the table's row lock (an order sent at the same
 * moment then lands either before the check or after the close, never between).
 */
export async function getGuestSessionClosureState(
  sessionId: string,
  sessionSnapshot?: SessionSnapshot,
  db: Prisma.TransactionClient = prisma
) {
  const session =
    sessionSnapshot ??
    (await db.guestSession.findUnique({
      where: { id: sessionId },
      select: {
        id: true,
        endedAt: true,
        startedAt: true,
      },
    }));

  if (!session) {
    return { missing: true as const, eligible: false as const };
  }

  if (session.endedAt) {
    return { ended: true as const, eligible: false as const };
  }

  const baseStartedAt = session.startedAt ?? new Date(0);

  // The bill is SHARED across the table within a shift, so closure must be
  // evaluated TABLE-WIDE, not per single session. Otherwise a guest whose
  // session doesn't own the table's single open order would see "nothing to
  // pay" and get auto-ended while the shared bill is still unpaid (and vice
  // versa, a session could be force-closed while another still owes).
  const sessionRow = await db.guestSession.findUnique({
    where: { id: sessionId },
    select: {
      tableId: true,
      shiftId: true,
      table: { select: { venueId: true } },
    },
  });

  // Table-wide only within the SAME shift. Without a shift, fall back to this
  // single session — never table-wide-across-all-history, which would drag in
  // confirmed payments/orders from previous shifts and mis-judge "fully paid".
  const scope: any =
    sessionRow?.tableId != null && sessionRow?.shiftId
      ? {
          tableId: sessionRow.tableId,
          ...(sessionRow.table?.venueId != null ? { table: { venueId: sessionRow.table.venueId } } : {}),
          session: { shiftId: sessionRow.shiftId },
        }
      : { sessionId };

  const [latestOrder, latestCall, latestPayment, pendingPaymentsCount, confirmedPayments, orders] =
    await Promise.all([
      db.order.findFirst({
        where: scope,
        orderBy: { createdAt: "desc" },
        select: { id: true, createdAt: true },
      }),
      db.staffCall.findFirst({
        where: scope,
        orderBy: { createdAt: "desc" },
        select: { id: true, createdAt: true },
      }),
      db.paymentRequest.findFirst({
        where: scope,
        orderBy: { createdAt: "desc" },
        select: { id: true, createdAt: true },
      }),
      db.paymentRequest.count({
        where: { ...scope, status: "PENDING" },
      }),
      db.paymentRequest.findMany({
        where: { ...scope, status: "CONFIRMED" },
        select: {
          status: true,
          createdAt: true,
          confirmedAt: true,
          itemsJson: true,
          confirmation: {
            select: {
              itemsJson: true,
              createdAt: true,
            },
          },
        },
      }),
      db.order.findMany({
        where: { ...scope, status: { not: "CANCELLED" } },
        select: {
          createdAt: true,
          status: true,
          items: {
            select: {
              id: true,
              qty: true,
              priceCzk: true,
            },
          },
        },
      }),
    ]);

  const activityPoints = [
    baseStartedAt,
    latestOrder?.createdAt,
    latestCall?.createdAt,
    latestPayment?.createdAt,
  ].filter((value): value is Date => Boolean(value));

  const lastActivityAt = activityPoints.reduce<Date>(
    (latest, current) => (current.getTime() > latest.getTime() ? current : latest),
    baseStartedAt
  );

  // A bill paid before this guest sat down belongs to an earlier party at the
  // table (same shift). It must not count as THIS guest having paid — that ended
  // a new guest's session minutes after the scan, and the table looked free.
  const paidDuringVisit = confirmedPayments.some(
    (payment) => paymentConfirmedAt(payment).getTime() >= baseStartedAt.getTime()
  );
  const unpaidQty = unpaidLines(orders, confirmedPayments).reduce((sum, line) => sum + line.qty, 0);
  const billFullyPaid = pendingPaymentsCount === 0 && unpaidQty === 0;
  // Nothing owed → staff may free the table by hand.
  const eligible = billFullyPaid;

  // Auto-ending, however, is strictly a POST-PAYMENT courtesy (hence the env
  // var name). It MUST additionally require a confirmed payment: to this
  // function "the guest paid everything" and "the guest has not ordered yet"
  // both look like an empty balance, so without this check a guest who is
  // simply reading the menu would be thrown off the table after the grace
  // period — before they ever got to call a waiter. The payment must also be
  // one made during this guest's visit, not an earlier party's at the table.
  const autoEndEligible = paidDuringVisit && billFullyPaid;

  return {
    eligible,
    autoEndEligible,
    autoEndsAt: autoEndEligible
      ? new Date(lastActivityAt.getTime() + SESSION_AUTO_END_AFTER_INACTIVITY_MS)
      : null,
  };
}

export async function expireGuestSessionIfInactiveAfterPayment(
  sessionId: string,
  sessionSnapshot?: SessionSnapshot
) {
  // Already-ended sessions are cheap to short-circuit.
  if (sessionSnapshot?.endedAt) {
    return { expired: true as const, reason: "ended" as const };
  }
  // Skip the expensive sweep if we checked this session very recently.
  if (shouldSkipExpiryCheck(sessionId)) {
    return { expired: false as const, autoEndsAt: null, throttled: true as const };
  }
  if (!(await mayHavePaidDuringVisit(sessionId, sessionSnapshot))) {
    return { expired: false as const, autoEndsAt: null, waitingForClosedBill: true as const };
  }

  const state = await getGuestSessionClosureState(sessionId, sessionSnapshot);

  if ("missing" in state) {
    return { expired: true as const, reason: "missing" as const };
  }

  if ("ended" in state) {
    return { expired: true as const, reason: "ended" as const };
  }

  if (!state.autoEndEligible || !state.autoEndsAt) {
    return { expired: false as const, autoEndsAt: null, waitingForClosedBill: true as const };
  }

  if (state.autoEndsAt.getTime() > Date.now()) {
    return { expired: false as const, autoEndsAt: state.autoEndsAt };
  }

  // Decided again under the table's row lock, as every close of a table: an
  // order being sent to it right now either lands first (the bill is open
  // again) or finds the visit ended — never an order on an ended visit.
  const { fresh, ended, venueId } = await prisma.$transaction(async (tx) => {
    const row = await tx.guestSession.findUnique({
      where: { id: sessionId },
      select: { tableId: true, table: { select: { venueId: true } } },
    });
    if (!row) return { fresh: { missing: true as const, eligible: false as const }, ended: false, venueId: null };
    await tx.$queryRaw`SELECT id FROM "Table" WHERE id = ${row.tableId} FOR NO KEY UPDATE`;
    const locked = await getGuestSessionClosureState(sessionId, undefined, tx);
    const due =
      !("missing" in locked) &&
      !("ended" in locked) &&
      locked.autoEndEligible &&
      !!locked.autoEndsAt &&
      locked.autoEndsAt.getTime() <= Date.now();
    if (due) await tx.guestSession.update({ where: { id: sessionId }, data: { endedAt: new Date() } });
    return { fresh: locked, ended: due, venueId: row.table.venueId };
  });

  if ("missing" in fresh) return { expired: true as const, reason: "missing" as const };
  if ("ended" in fresh) return { expired: true as const, reason: "ended" as const };
  if (ended) {
    // The table may be free now.
    if (venueId !== null) emitStaffEvent(venueId, { kind: "DATA_CHANGED" });
    return { expired: true as const, reason: "auto-ended" as const, autoEndsAt: fresh.autoEndsAt };
  }
  if (!fresh.autoEndEligible || !fresh.autoEndsAt) {
    return { expired: false as const, autoEndsAt: null, waitingForClosedBill: true as const };
  }
  return { expired: false as const, autoEndsAt: fresh.autoEndsAt };
}
