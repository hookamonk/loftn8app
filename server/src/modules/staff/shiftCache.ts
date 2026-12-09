import type { Prisma } from "@prisma/client";
import { prisma } from "../../db/prisma";
import { HttpError } from "../../utils/httpError";

const OPEN_SHIFT_CACHE_TTL_MS = 5_000;

type OpenShiftSnapshot = {
  id: string;
  venueId: number;
  status: "OPEN" | "CLOSED";
  openedAt: Date;
  closedAt: Date | null;
};

type CacheEntry = {
  expiresAt: number;
  shift: OpenShiftSnapshot | null;
};

const openShiftCache = new Map<number, CacheEntry>();

export function invalidateOpenShiftCache(venueId?: number) {
  if (typeof venueId === "number") {
    openShiftCache.delete(venueId);
    return;
  }

  openShiftCache.clear();
}

function queryOpenShift(venueId: number): Promise<OpenShiftSnapshot | null> {
  return prisma.shift.findFirst({
    where: { venueId, status: "OPEN" },
    orderBy: { openedAt: "desc" },
    select: {
      id: true,
      venueId: true,
      status: true,
      openedAt: true,
      closedAt: true,
    },
  });
}

export async function getOpenShift(venueId: number, opts?: { fresh?: boolean }) {
  const now = Date.now();
  const cached = openShiftCache.get(venueId);

  if (!opts?.fresh && cached && cached.expiresAt > now) {
    return cached.shift;
  }

  const shift = await queryOpenShift(venueId);
  openShiftCache.set(venueId, {
    expiresAt: now + OPEN_SHIFT_CACHE_TTL_MS,
    shift,
  });

  return shift;
}

export async function getOpenShiftOrThrow(venueId: number, opts?: { fresh?: boolean }) {
  const shift = await getOpenShift(venueId, opts);
  if (!shift) {
    throw new HttpError(409, "SHIFT_NOT_OPEN", "No active shift");
  }

  return shift;
}

/**
 * In a transaction, after the table's row lock: the shift is still open, and
 * stays open until the caller commits — shift close updates this row, so it
 * waits for us and its report then counts what we wrote.
 */
export async function lockOpenShift(tx: Prisma.TransactionClient, shiftId: string, message = "No active shift") {
  const open = await tx.$queryRaw<unknown[]>`SELECT 1 FROM "Shift" WHERE id = ${shiftId} AND status = 'OPEN' FOR SHARE`;
  if (open.length === 0) throw new HttpError(409, "SHIFT_NOT_OPEN", message);
}

type AttachedSession = {
  id: string;
  shiftId: string | null;
  table: { venueId: number };
  /** Whether the venue has an open shift right now (shiftId is then that one). */
  shiftOpen: boolean;
};

/**
 * Attach a guest session to the venue's currently open shift if it isn't
 * already. Uses a fresh shift lookup (skipping the cache) so a guest action
 * never binds to a just-closed shift — otherwise the resulting call/order would
 * be invisible on the staff dashboard, which filters by the open shift.
 */
export async function attachSessionToActiveShiftIfNeeded(
  sessionId: string
): Promise<AttachedSession> {
  const session = await prisma.guestSession.findUnique({
    where: { id: sessionId },
    select: {
      id: true,
      shiftId: true,
      table: { select: { venueId: true } },
    },
  });

  if (!session) throw new HttpError(401, "SESSION_INVALID", "Session invalid");

  const activeShift = await getOpenShift(session.table.venueId, { fresh: true });

  if (!activeShift) return { ...session, shiftOpen: false };
  if (session.shiftId === activeShift.id) return { ...session, shiftOpen: true };

  await prisma.guestSession.update({
    where: { id: session.id },
    data: { shiftId: activeShift.id },
  });

  return { ...session, shiftId: activeShift.id, shiftOpen: true };
}

/**
 * The same, for a guest action staff must see (a call, a bill): with no open
 * shift it would be invisible on every staff screen (and a bill would span the
 * table's whole history), so it is refused instead.
 */
export async function attachSessionToOpenShiftOrThrow(sessionId: string) {
  const session = await attachSessionToActiveShiftIfNeeded(sessionId);
  if (!session.shiftOpen || !session.shiftId) {
    throw new HttpError(409, "SHIFT_NOT_OPEN", "No active shift");
  }
  return { ...session, shiftId: session.shiftId };
}
