import type { CookieOptions, Response } from "express";
import { env } from "../config/env";

/**
 * The one place auth cookies (guest account `uid`, table session `gsid`, staff
 * `sid`) are written and cleared, so every one gets the same flags.
 *
 * SameSite=Lax always: the app is served same-origin (the site rewrites /api
 * to this server), so the browser never needs to send these cookies on a
 * cross-site POST — and refusing to closes the hole where a foreign page's
 * form could act with the user's session (e.g. close the shift).
 */
function authCookieOptions(): CookieOptions {
  return {
    httpOnly: true,
    sameSite: "lax",
    secure: env.NODE_ENV === "production",
    domain: env.COOKIE_DOMAIN || undefined,
    path: "/",
  };
}

export function setAuthCookie(res: Response, name: string, value: string, maxAgeSec: number) {
  res.cookie(name, value, { ...authCookieOptions(), maxAge: maxAgeSec * 1000 });
}

export function clearAuthCookie(res: Response, name: string) {
  res.clearCookie(name, authCookieOptions());
}
