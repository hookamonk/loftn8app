import { Router } from "express";
import { prisma } from "../../db/prisma";
import { asyncHandler } from "../../utils/asyncHandler";
import { HttpError } from "../../utils/httpError";
import { requireStaffAuth, requireStaffRole } from "./staff.middleware";
import { getOpenShift, getOpenShiftOrThrow, invalidateOpenShiftCache } from "./shiftCache";
import { emitStaffEvent } from "./staffEvents";
import { sleepTicketRemindersIfNoShift, wakeTicketReminders } from "./tickets.service";
import { toPublicTable } from "./tableView";

export const staffShiftRouter = Router();

staffShiftRouter.use(requireStaffAuth);

// staff venue
staffShiftRouter.get(
  "/current",
  asyncHandler(async (req, res) => {
    const venueId = req.staff!.venueId;

    const shift = await getOpenShift(venueId);
    if (!shift) {
      return res.json({ ok: true, shift: null });
    }

    const participants = await prisma.shiftParticipant.findMany({
      where: {
        shiftId: shift.id,
        isActive: true,
      },
      select: {
        id: true,
        staffId: true,
        role: true,
        joinedAt: true,
        staff: {
          select: {
            id: true,
            username: true,
            role: true,
          },
        },
      },
    });

    res.json({
      ok: true,
      shift: {
        ...shift,
        participants,
      },
    });
  })
);

// manager open
staffShiftRouter.post(
  "/open",
  requireStaffRole(["MANAGER"]),
  asyncHandler(async (req, res) => {
    const venueId = req.staff!.venueId;
    const managerId = req.staff!.staffId;

    // Guarantee EXACTLY ONE open shift per venue, even if two managers (or a
    // double-tap) hit "open" at the same moment. A per-venue Postgres advisory
    // lock serializes the check-then-create inside one transaction, so the
    // second request sees the first's shift and is rejected. Venue scoping is
    // already enforced upstream (req.staff.venueId), so Garden can only open a
    // Garden shift, Žižkov a Žižkov shift, etc.
    const shift = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${venueId})`;

      const existing = await tx.shift.findFirst({
        where: { venueId, status: "OPEN" },
        select: { id: true },
      });
      if (existing) {
        throw new HttpError(409, "SHIFT_ALREADY_OPEN", "Смена уже открыта");
      }

      return tx.shift.create({
        data: {
          venueId,
          openedByManagerId: managerId,
          participants: {
            create: {
              staffId: managerId,
              role: "MANAGER",
              isActive: true,
            },
          },
        },
        include: {
          participants: {
            where: { isActive: true },
            select: {
              id: true,
              staffId: true,
              role: true,
              joinedAt: true,
            },
          },
        },
      });
    });

    invalidateOpenShiftCache(venueId);
    // Every screen of the venue (a station tablet waiting for the shift too) refreshes now.
    emitStaffEvent(venueId, { kind: "DATA_CHANGED" });
    wakeTicketReminders();

    res.json({ ok: true, shift });
  })
);

// staff join
staffShiftRouter.post(
  "/join",
  asyncHandler(async (req, res) => {
    const venueId = req.staff!.venueId;
    const staffId = req.staff!.staffId;
    const role = req.staff!.role;

    const shift = await getOpenShiftOrThrow(venueId);

    const participant = await prisma.shiftParticipant.upsert({
      where: {
        shiftId_staffId: {
          shiftId: shift.id,
          staffId,
        },
      },
      update: {
        isActive: true,
        leftAt: null,
        role,
      },
      create: {
        shiftId: shift.id,
        staffId,
        role,
        isActive: true,
      },
    });

    res.json({ ok: true, shiftId: shift.id, participant });
  })
);

// manager close
staffShiftRouter.post(
  "/close",
  requireStaffRole(["MANAGER"]),
  asyncHandler(async (req, res) => {
    const venueId = req.staff!.venueId;
    const managerId = req.staff!.staffId;

    // Same per-venue advisory lock as /open: opening and closing (or two
    // managers closing) never interleave. The shift is read fresh inside it.
    const closed = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${venueId})`;

      const open = await tx.shift.findFirst({
        where: { venueId, status: "OPEN" },
        orderBy: { openedAt: "desc" },
        select: { id: true },
      });
      if (!open) {
        throw new HttpError(404, "SHIFT_NOT_FOUND", "Смена не открыта");
      }

      // The shift's row lock first, the closing time after it. A bill being
      // issued or confirmed holds this row FOR SHARE: the lock waits until it
      // is committed, so it is seen below and its payment falls inside the
      // shift's window (the report, «Закрытые счета»). A bill started after
      // this finds the shift closed. NO KEY UPDATE (what the update takes
      // anyway): rows that only reference the shift are not held up.
      const [row] = await tx.$queryRaw<Array<{ status: string }>>`
        SELECT status FROM "Shift" WHERE id = ${open.id} FOR NO KEY UPDATE`;
      if (row?.status !== "OPEN") {
        throw new HttpError(409, "SHIFT_ALREADY_CLOSED", "Смена уже закрыта");
      }
      const now = new Date();

      // A bill still waiting may already be paid at the terminal: it is never
      // cancelled silently — the shift stays open until staff confirm or
      // cancel it.
      const pending = await tx.paymentRequest.findMany({
        where: { status: "PENDING", session: { shiftId: open.id } },
        orderBy: { createdAt: "asc" },
        select: { table: { select: { code: true, label: true } } },
      });
      if (pending.length > 0) {
        const tables = Array.from(new Set(pending.map((payment) => toPublicTable(payment.table).code)));
        throw new HttpError(
          409,
          "PENDING_PAYMENTS",
          `Есть неподтверждённые счета: стол ${tables.join(", ")}. Подтвердите или отмените их.`
        );
      }

      await tx.shift.update({
        where: { id: open.id },
        data: { status: "CLOSED", closedAt: now, closedByManagerId: managerId },
      });

      await tx.shiftParticipant.updateMany({
        where: { shiftId: open.id, isActive: true },
        data: { isActive: false, leftAt: now },
      });

      await tx.guestSession.updateMany({
        where: { shiftId: open.id, endedAt: null },
        data: { endedAt: now },
      });

      return { shiftId: open.id, closedAt: now };
    }, { timeout: 15000, maxWait: 5000 });

    invalidateOpenShiftCache(venueId);
    emitStaffEvent(venueId, { kind: "DATA_CHANGED" });
    void sleepTicketRemindersIfNoShift().catch((e) => console.warn("ticket reminders: sleep check failed", e));

    res.json({ ok: true, shiftId: closed.shiftId, closedAt: closed.closedAt });
  })
);
