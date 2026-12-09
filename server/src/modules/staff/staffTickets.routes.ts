import { Router } from "express";
import { z } from "zod";
import { asyncHandler } from "../../utils/asyncHandler";
import { HttpError } from "../../utils/httpError";
import { requireStaffAuth } from "./staff.middleware";
import { getOpenShiftOrThrow } from "./shiftCache";
import { ETA_MINUTES, listTickets, markLinesReady, moveTicket, setTicketEta, type TicketAction } from "./tickets.service";
import { staffDeviceOf } from "./staffDevice";
import { callWaiter, stationCallState } from "./stationCalls.service";

/**
 * Station tickets for the current shift.
 *
 *   GET  /staff/tickets?view=active|history   history: everything of this shift («История»)
 *                                             (served: old cached phones' «Выданные за смену»)
 *   POST /staff/tickets/:id/accept   station: «Принять»
 *   POST /staff/tickets/:id/ready    station: «Готово» — on its way to the table, the waiter is alerted
 *   POST /staff/tickets/:id/eta      station: «Выдача через 10–40 мин» (busy hours)
 *   POST /staff/tickets/:id/items/:itemId/ready   kitchen: one dish ready («по готовности»)
 *   POST /staff/tickets/call-waiter  station: «Позвать официанта»
 *
 * Who may do what is decided in roles.ts; every list is already filtered to
 * the stations the caller works with.
 */
export const staffTicketsRouter = Router();
staffTicketsRouter.use(requireStaffAuth);

const ListQuerySchema = z.object({
  view: z.enum(["active", "history", "served"]).default("active"),
});

staffTicketsRouter.get(
  "/",
  asyncHandler(async (req, res) => {
    const parsed = ListQuerySchema.safeParse(req.query);
    if (!parsed.success) throw new HttpError(400, "INVALID_INPUT", "view: active | history");
    const { view } = parsed.data;
    const venueId = req.staff!.venueId;
    const shift = await getOpenShiftOrThrow(venueId);

    const [{ tickets, readySince }, stationCall] = await Promise.all([
      listTickets({ venueId, shiftId: shift.id, role: req.staff!.role, view }),
      // A station tablet also sees its «Позвать официанта» state (on its main screen only).
      view === "active" ? stationCallState(venueId, shift.id, req.staff!.role) : null,
    ]);
    // shiftId: a station tablet joins a newly opened shift by itself.
    res.json({ ok: true, shiftId: shift.id, tickets, readySince, stationCall, serverTime: new Date().toISOString() });
  })
);

const ACTIONS: TicketAction[] = ["accept", "ready"];

for (const action of ACTIONS) {
  staffTicketsRouter.post(
    `/:id/${action}`,
    asyncHandler(async (req, res) => {
      const venueId = req.staff!.venueId;
      const shift = await getOpenShiftOrThrow(venueId);

      const result = await moveTicket({
        ticketId: String(req.params.id),
        venueId,
        shiftId: shift.id,
        staffId: req.staff!.staffId,
        role: req.staff!.role,
        action,
        deviceId: staffDeviceOf(req),
      });
      res.json({ ok: true, ...result });
    })
  );
}

const EtaSchema = z.object({
  minutes: z
    .number()
    .int()
    .refine((m) => (ETA_MINUTES as readonly number[]).includes(m))
    .nullable(),
});

staffTicketsRouter.post(
  "/:id/eta",
  asyncHandler(async (req, res) => {
    const venueId = req.staff!.venueId;
    const shift = await getOpenShiftOrThrow(venueId);
    const parsed = EtaSchema.safeParse(req.body);
    if (!parsed.success) throw new HttpError(400, "INVALID_INPUT", "Время: от 10 до 40 минут");
    const { minutes } = parsed.data;

    const result = await setTicketEta({
      ticketId: String(req.params.id),
      venueId,
      shiftId: shift.id,
      staffId: req.staff!.staffId,
      role: req.staff!.role,
      minutes,
    });
    res.json({ ok: true, ...result });
  })
);

// Kitchen, «по готовности»: one dish is ready (the waiters hear it).
staffTicketsRouter.post(
  "/:id/items/:itemId/ready",
  asyncHandler(async (req, res) => {
    const venueId = req.staff!.venueId;
    const shift = await getOpenShiftOrThrow(venueId);
    const result = await markLinesReady({
      ticketId: String(req.params.id),
      venueId,
      shiftId: shift.id,
      staffId: req.staff!.staffId,
      role: req.staff!.role,
      deviceId: staffDeviceOf(req),
      itemIds: [String(req.params.itemId)],
    });
    res.json({ ok: true, ...result });
  })
);

// Kitchen / bar tablet: «Позвать официанта».
staffTicketsRouter.post(
  "/call-waiter",
  asyncHandler(async (req, res) => {
    const venueId = req.staff!.venueId;
    const shift = await getOpenShiftOrThrow(venueId);
    const result = await callWaiter({ venueId, shiftId: shift.id, staffId: req.staff!.staffId, role: req.staff!.role });
    res.json({ ok: true, ...result });
  })
);
