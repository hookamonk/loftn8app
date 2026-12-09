import type { RequestHandler, Response } from "express";
import jwt from "jsonwebtoken";
import { prisma } from "../../db/prisma";
import { HttpError } from "../../utils/httpError";
import { env } from "../../config/env";
import type { StaffRole } from "@prisma/client";
import { normalizeVenueSlug, resolveVenueSlug } from "../../config/venues";
import { clearAuthCookie, setAuthCookie } from "../../utils/cookies";

const STAFF_COOKIE_NAME = "sid";

// A staff login lasts 7 days and slides: a token older than a day is re-issued
// on the next request, so a tablet that stays open never silently logs out.
const STAFF_TOKEN_TTL_SEC = 60 * 60 * 24 * 7;
const STAFF_TOKEN_REFRESH_AFTER_SEC = 60 * 60 * 24;

// Always use the validated secret from env (config/env.ts requires min 20 chars).
// No insecure fallback — a hardcoded default would let anyone forge ADMIN tokens.
const JWT_STAFF_SECRET = env.JWT_STAFF_SECRET;

export function clearStaffCookie(res: Response) {
  clearAuthCookie(res, STAFF_COOKIE_NAME);
}

/**
 * Sign a fresh 7-day staff token and put it in the cookie. `sv` is the
 * account's sessionVersion: a new password (staff:sync) bumps it, and every
 * token signed before stops working. A token from before `sv` existed counts
 * as version 0, so the update itself logs nobody out.
 */
export function issueStaffSession(
  res: Response,
  staff: { id: string; venueId: number; role: StaffRole; sessionVersion: number }
) {
  const token = jwt.sign(
    { staffId: staff.id, venueId: staff.venueId, role: staff.role, sv: staff.sessionVersion },
    JWT_STAFF_SECRET,
    { expiresIn: STAFF_TOKEN_TTL_SEC }
  );
  setAuthCookie(res, STAFF_COOKIE_NAME, token, STAFF_TOKEN_TTL_SEC);
}

const staffAuthRequired = () => new HttpError(401, "STAFF_AUTH_REQUIRED", "Staff auth required");

export const requireStaffAuth: RequestHandler = async (req, res, next) => {
  try {
    const token = (req.cookies?.[STAFF_COOKIE_NAME] as string | undefined) ?? undefined;
    if (!token) throw staffAuthRequired();

    // A missing, forged or expired token is "log in again" (401), never a 500.
    let payload: { staffId: string; sv?: unknown; iat?: number };
    try {
      payload = jwt.verify(token, JWT_STAFF_SECRET) as typeof payload;
    } catch {
      clearStaffCookie(res);
      throw staffAuthRequired();
    }

    const staff = await prisma.staffUser.findUnique({
      where: { id: payload.staffId },
      include: {
        venue: {
          select: { slug: true },
        },
      },
    });
    if (!staff || !staff.isActive) {
      clearStaffCookie(res);
      throw new HttpError(401, "STAFF_INVALID", "Staff session invalid");
    }
    // Signed before the password last changed: log in again.
    const tokenVersion = typeof payload.sv === "number" ? payload.sv : 0;
    if (tokenVersion !== staff.sessionVersion) {
      clearStaffCookie(res);
      throw staffAuthRequired();
    }

    const requestedVenueSlug = String(req.headers["x-venue-slug"] ?? "").trim();
    if (requestedVenueSlug) {
      const requestedVenue = resolveVenueSlug(requestedVenueSlug);
      if (!requestedVenue) {
        clearStaffCookie(res);
        throw new HttpError(400, "INVALID_BRANCH", "Invalid branch");
      }
      const staffVenueSlug = normalizeVenueSlug(staff.venue?.slug ?? null);
      if (staffVenueSlug !== requestedVenue) {
        clearStaffCookie(res);
        throw new HttpError(409, "STAFF_BRANCH_MISMATCH", "Staff session belongs to another branch");
      }
    }

    // Sliding session (see STAFF_TOKEN_REFRESH_AFTER_SEC).
    const ageSec = Math.floor(Date.now() / 1000) - (payload.iat ?? 0);
    if (ageSec > STAFF_TOKEN_REFRESH_AFTER_SEC) issueStaffSession(res, staff);

    req.staff = { staffId: staff.id, venueId: staff.venueId, role: staff.role };
    next();
  } catch (e) {
    next(e);
  }
};

export function requireStaffRole(roles: StaffRole[]): RequestHandler {
  return (req, _res, next) => {
    if (!req.staff) return next(staffAuthRequired());
    if (!roles.includes(req.staff.role)) return next(new HttpError(403, "STAFF_FORBIDDEN", "Forbidden"));
    next();
  };
}

export const requireAdminOnly = requireStaffRole(["ADMIN"]);
