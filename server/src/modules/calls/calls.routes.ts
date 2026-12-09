import { Router } from "express";
import { z } from "zod";
import { prisma } from "../../db/prisma";
import { asyncHandler } from "../../utils/asyncHandler";
import { validate } from "../../middleware/validate";
import { HttpError } from "../../utils/httpError";
import { guestSessionAuth } from "../../middleware/auth/guestSession";
import { requireUser } from "../../middleware/auth/requireUser";
import { notifyCallCreated } from "../staff/push.service";
import { attachSessionToOpenShiftOrThrow } from "../staff/shiftCache";
import { emitGuestEvent } from "../guest/guestEvents";

export const callsRouter = Router();

const CreateCallSchema = z.object({
  type: z.enum(["WAITER", "HOOKAH", "BILL", "HELP"]),
  message: z.string().max(500).optional(),
});

// Every new call alerts the staff's phones. A table needs a few calls an
// evening; these ceilings per visit only stop a script (or a stuck finger).
// Only calls actually created count: a re-tap of an open call is answered
// with that call and never runs into the limit.
const CALLS_PER_MINUTE = 6;
const CALLS_PER_HOUR = 30;
const TOO_MANY_CALLS = "Too many requests. Please wait a moment.";

// First key of the per-table advisory lock below ('call'); the station calls'
// lock is keyed by venue id, so the two never meet.
const CALL_LOCK_NAMESPACE = 0x63616c6c;

callsRouter.post(
  "/",
  guestSessionAuth,
  // Only registered guests may call staff / order. Unregistered guests get the
  // menu only.
  requireUser,
  validate(CreateCallSchema),
  asyncHandler(async (req, res) => {
    const session = req.guestSession!;
    // No open shift → 409 SHIFT_NOT_OPEN: a call nobody can see must not be created.
    const attachedSession = await attachSessionToOpenShiftOrThrow(session.id);

    const body = req.body as z.infer<typeof CreateCallSchema>;

    // A call still open (not yet handled) is answered with that call: no
    // second card, no second alert. "Call the waiter" is the request to order
    // and belongs to the table (whoever at it called); the others are this
    // guest's own — a message only when it is the same text (a double tap),
    // a different one is a new message. Under a per-table lock, so two taps
    // that reach the server at once still make one call.
    const { call, created } = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${CALL_LOCK_NAMESPACE}::int, ${session.tableId}::int)`;

      const open = await tx.staffCall.findFirst({
        where: {
          type: body.type,
          status: { in: ["NEW", "ACKED"] },
          ...(body.type === "WAITER"
            ? { tableId: session.tableId, session: { shiftId: attachedSession.shiftId } }
            : { sessionId: session.id, ...(body.type === "HELP" ? { message: body.message ?? null } : {}) }),
        },
        orderBy: { createdAt: "desc" },
        select: { id: true, type: true, status: true },
      });
      if (open) return { call: open, created: false };

      const hourAgo = new Date(Date.now() - 60 * 60_000);
      const recent = await tx.staffCall.findMany({
        where: { sessionId: session.id, createdAt: { gte: hourAgo } },
        orderBy: { createdAt: "desc" },
        take: CALLS_PER_HOUR,
        select: { createdAt: true },
      });
      const minuteAgo = Date.now() - 60_000;
      if (
        recent.length >= CALLS_PER_HOUR ||
        recent.filter((c) => c.createdAt.getTime() >= minuteAgo).length >= CALLS_PER_MINUTE
      ) {
        throw new HttpError(429, "RATE_LIMITED", TOO_MANY_CALLS);
      }


      const call = await tx.staffCall.create({
        data: {
          sessionId: session.id,
          tableId: session.tableId,
          type: body.type,
          message: body.message,
        },
        select: { id: true, type: true, status: true },
      });
      return { call, created: true };
    });

    if (created) {
      void notifyCallCreated(call.id).catch((e) => {
        console.warn("push notifyCallCreated failed", e);
      });
      emitGuestEvent(session.tableId, "call-created");
    }

    res.json({ ok: true, call });
  })
);
