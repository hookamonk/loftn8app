import { Router } from "express";
import { asyncHandler } from "../../utils/asyncHandler";
import { requireStaffAuth, requireStaffRole } from "./staff.middleware";
import { getOpenShiftOrThrow } from "./shiftCache";
import { shiftBillHistory, shiftOrderHistory } from "./staffHistory.service";

/**
 * «История» of the current shift for the waiters and the manager.
 *
 *   GET /staff/history/orders   every order sent
 *   GET /staff/history/bills    every bill paid
 */
export const staffHistoryRouter = Router();
staffHistoryRouter.use(requireStaffAuth);
staffHistoryRouter.use(requireStaffRole(["WAITER", "MANAGER"]));

staffHistoryRouter.get(
  "/orders",
  asyncHandler(async (req, res) => {
    const shift = await getOpenShiftOrThrow(req.staff!.venueId);
    res.setHeader("Cache-Control", "private, no-store");
    res.json({ ok: true, orders: await shiftOrderHistory(shift.id) });
  })
);

staffHistoryRouter.get(
  "/bills",
  asyncHandler(async (req, res) => {
    const shift = await getOpenShiftOrThrow(req.staff!.venueId);
    res.setHeader("Cache-Control", "private, no-store");
    res.json({ ok: true, bills: await shiftBillHistory(shift) });
  })
);
