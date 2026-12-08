import { Router } from "express";
import { z } from "zod";
import { prisma } from "../../db/prisma";
import { asyncHandler } from "../../utils/asyncHandler";
import { validate } from "../../middleware/validate";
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

    // "Call the waiter" is the request to order, and it shows up as a card in
    // the staff Orders tab. Tapping it again (impatient guest, second person at
    // the table) must NOT pile up duplicate cards for the same table — reuse the
    // open one and just re-notify the team.
    let call =
      body.type === "WAITER"
        ? await prisma.staffCall.findFirst({
            where: {
              tableId: session.tableId,
              table: { venueId: session.table.venueId },
              type: "WAITER",
              status: { in: ["NEW", "ACKED"] },
              session: { shiftId: attachedSession.shiftId },
            },
            orderBy: { createdAt: "desc" },
          })
        : null;

    if (!call) {
      call = await prisma.staffCall.create({
        data: {
          sessionId: session.id,
          tableId: session.tableId,
          type: body.type,
          message: body.message,
        },
      });
    }

    void notifyCallCreated(call.id).catch((e) => {
      console.warn("push notifyCallCreated failed", e);
    });

    emitGuestEvent(session.tableId, "call-created");

    res.json({ ok: true, call });
  })
); 
