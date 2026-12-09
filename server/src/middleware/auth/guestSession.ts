import type { NextFunction, Request, Response } from "express";
import type { Prisma } from "@prisma/client";
import jwt from "jsonwebtoken";
import { env } from "../../config/env";
import { resolveVenueSlug } from "../../config/venues";
import { prisma } from "../../db/prisma";
import { emitStaffEvent } from "../../modules/staff/staffEvents";
import { expireGuestSessionIfInactiveAfterPayment } from "../../modules/guest/sessionExpiry";
import { HttpError } from "../../utils/httpError";
import { clearAuthCookie, setAuthCookie } from "../../utils/cookies";
import { findCookieUser } from "./userCookie";

/**
 * The guest's table visit («gsid» cookie). One lookup behind the guest routes
 * (feed, calls, bills, live channel) and /guest/me + /guest/session, so they
 * all agree on whether a visit is still on and whose it is.
 */
const GUEST_SESSION_COOKIE = "gsid";
const GUEST_SESSION_TTL_SEC = 60 * 60 * 24;

/** The table as every reader of a visit needs it (codes, names, venue). */
export const guestTableSelect = {
	id: true,
	code: true,
	label: true,
	displayName: true,
	slug: true,
	venueId: true,
	venue: { select: { slug: true, name: true } },
} satisfies Prisma.TableSelect;

export const guestSessionSelect = {
	id: true,
	tableId: true,
	userId: true,
	shiftId: true,
	startedAt: true,
	endedAt: true,
	table: { select: guestTableSelect },
} satisfies Prisma.GuestSessionSelect;

export type GuestSessionRow = Prisma.GuestSessionGetPayload<{ select: typeof guestSessionSelect }>;

export function issueGuestSessionCookie(res: Response, sessionId: string) {
	const token = jwt.sign({ sessionId }, env.JWT_GUEST_SESSION_SECRET, { expiresIn: GUEST_SESSION_TTL_SEC });
	setAuthCookie(res, GUEST_SESSION_COOKIE, token, GUEST_SESSION_TTL_SEC);
}

export function clearGuestSessionCookie(res: Response) {
	clearAuthCookie(res, GUEST_SESSION_COOKIE);
}

/** The visit the request's cookie names, or null (none, forged, expired token). Never touches the database. */
function readGuestSessionId(req: Request): string | null {
	const raw = req.cookies?.[GUEST_SESSION_COOKIE] as string | undefined;
	if (!raw) return null;
	try {
		const payload = jwt.verify(raw, env.JWT_GUEST_SESSION_SECRET) as { sessionId?: unknown };
		return typeof payload.sessionId === "string" ? payload.sessionId : null;
	} catch {
		return null;
	}
}

/**
 * none / invalid: no cookie, or a forged or expired one. ended: gone, ended by
 * staff, or auto-ended just now after the bill was paid. bad-venue: the request
 * names a venue that does not exist. other-venue: the visit is in another venue
 * than the one the app is showing.
 */
type GuestSessionLookup =
	| { kind: "none" | "invalid" | "ended" | "bad-venue" | "other-venue" }
	| { kind: "ok"; session: GuestSessionRow };

/**
 * The visit of the request's cookie. A database error is thrown (the client
 * retries): it must never look like "this phone has no table".
 * `requestedVenue`: the venue the app is showing ("" = no check).
 */
export async function lookupGuestSession(req: Request, requestedVenue: string): Promise<GuestSessionLookup> {
	if (!req.cookies?.[GUEST_SESSION_COOKIE]) return { kind: "none" };
	const sessionId = readGuestSessionId(req);
	if (!sessionId) return { kind: "invalid" };

	const session = await prisma.guestSession.findUnique({ where: { id: sessionId }, select: guestSessionSelect });
	if (!session || session.endedAt) return { kind: "ended" };

	if (requestedVenue) {
		const venue = resolveVenueSlug(requestedVenue);
		if (!venue) return { kind: "bad-venue" };
		if (resolveVenueSlug(session.table.venue.slug) !== venue) return { kind: "other-venue" };
	}

	const expiry = await expireGuestSessionIfInactiveAfterPayment(session.id, session);
	if (expiry.expired) return { kind: "ended" };

	return { kind: "ok", session };
}

/**
 * The signed-in guest (null: signed out), with the visit attached to them: a
 * guest who signs in after scanning gets the visit, so staff see the name at
 * the table and the bill and cashback are theirs.
 */
export async function bindCookieUser(req: Request, session: GuestSessionRow) {
	const found = await findCookieUser(req, (id) => prisma.user.findUnique({ where: { id } }));
	const user = found?.user ?? null;
	if (!user || session.userId === user.id) return { session, user };

	const synced = await prisma.guestSession.update({
		where: { id: session.id },
		data: { userId: user.id },
		select: guestSessionSelect,
	});
	// The staff table list shows who sits there: refresh it now that the
	// visit really carries the guest (not before).
	emitStaffEvent(session.table.venueId, { kind: "DATA_CHANGED" });
	return { session: synced, user };
}

/**
 * The same at sign-in: the visit open in this browser goes to the guest who
 * just signed in. Never fails the caller: a stale cookie or a failed write
 * leaves the visit as it was, and the sign-in still succeeds.
 */
export async function bindVisitToUser(req: Request, userId: string) {
	const sessionId = readGuestSessionId(req);
	if (!sessionId) return;
	try {
		const session = await prisma.guestSession.findUnique({
			where: { id: sessionId },
			select: { userId: true, endedAt: true, table: { select: { venueId: true } } },
		});
		if (!session || session.endedAt || session.userId === userId) return;
		await prisma.guestSession.update({ where: { id: sessionId }, data: { userId } });
		emitStaffEvent(session.table.venueId, { kind: "DATA_CHANGED" });
	} catch {
		// The visit stays as it was; signing in still succeeds.
	}
}

/** Guest routes that act at the table: a live visit is required; the account is optional. */
export async function guestSessionAuth(req: Request, res: Response, next: NextFunction) {
	const lookup = await lookupGuestSession(req, String(req.headers["x-venue-slug"] ?? "").trim());
	switch (lookup.kind) {
		case "none":
			return next(new HttpError(401, "NO_GUEST_SESSION", "Guest session is required"));
		case "invalid":
			return next(new HttpError(401, "INVALID_GUEST_SESSION", "Invalid guest session token"));
		case "ended":
			clearGuestSessionCookie(res);
			return next(new HttpError(401, "SESSION_NOT_FOUND", "Session not found or ended"));
		case "bad-venue":
			return next(new HttpError(400, "INVALID_BRANCH", "Invalid branch"));
		case "other-venue":
			return next(new HttpError(409, "SESSION_BRANCH_MISMATCH", "Guest session belongs to another branch"));
	}

	const { session, user } = await bindCookieUser(req, lookup.session);
	req.guestSession = session;
	if (user) req.user = user;
	next();
}
