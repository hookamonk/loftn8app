import type { Request, Response } from "express";
import jwt from "jsonwebtoken";
import { env } from "../../config/env";
import { setAuthCookie } from "../../utils/cookies";

/**
 * The guest's account cookie («uid»). One place signs it and one place reads
 * it, so every route agrees on who is signed in.
 *
 * `sv` is the account's sessionVersion when the cookie was issued. Changing the
 * password bumps it, and every cookie issued before stops working (all other
 * phones are signed out). A cookie from before sessionVersion existed has no
 * `sv` and counts as version 0, so nobody is signed out by the update itself.
 */
export const USER_COOKIE = "uid";
export const USER_TOKEN_TTL_SEC = 60 * 60 * 24 * 180;
/** A cookie older than this is re-issued on /auth/guest/me (slides the session forward). */
export const USER_TOKEN_REFRESH_AFTER_SEC = 60 * 60 * 24;

export type UserToken = { userId: string; sv: number; iat: number };

export function issueUserCookie(res: Response, user: { id: string; sessionVersion: number }) {
  const token = jwt.sign({ userId: user.id, sv: user.sessionVersion }, env.JWT_USER_SECRET, {
    expiresIn: USER_TOKEN_TTL_SEC,
  });
  setAuthCookie(res, USER_COOKIE, token, USER_TOKEN_TTL_SEC);
}

/** The signed token of the request's cookie, or null (none, bad signature, expired). Never touches the database. */
export function readUserToken(req: Request): UserToken | null {
  const raw = req.cookies?.[USER_COOKIE] as string | undefined;
  if (!raw) return null;
  try {
    const payload = jwt.verify(raw, env.JWT_USER_SECRET) as { userId?: unknown; sv?: unknown; iat?: unknown };
    if (typeof payload.userId !== "string") return null;
    return {
      userId: payload.userId,
      sv: typeof payload.sv === "number" ? payload.sv : 0,
      iat: typeof payload.iat === "number" ? payload.iat : 0,
    };
  } catch {
    return null;
  }
}

/** The account loaded for a token is the one the token was issued for (not signed out by a password change since). */
export function tokenStillValid(token: UserToken, user: { sessionVersion: number } | null): boolean {
  return !!user && user.sessionVersion === token.sv;
}

/**
 * The signed-in account, loaded with the caller's own query (it must select
 * `sessionVersion`). Null when signed out or the cookie is no longer valid.
 * A database error is thrown — a real failure, never a silent sign-out.
 */
export async function findCookieUser<T extends { sessionVersion: number }>(
  req: Request,
  load: (userId: string) => Promise<T | null>
): Promise<{ user: T; token: UserToken } | null> {
  const token = readUserToken(req);
  if (!token) return null;
  const user = await load(token.userId);
  if (!user || !tokenStillValid(token, user)) return null;
  return { user, token };
}
