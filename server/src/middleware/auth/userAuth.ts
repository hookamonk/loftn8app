import type { NextFunction, Request, Response } from "express";
import { prisma } from "../../db/prisma";
import { HttpError } from "../../utils/httpError";
import { findCookieUser } from "./userCookie";

/** The guest must be signed in (valid `uid` cookie); the account is put on req.user. */
export async function userAuth(req: Request, _res: Response, next: NextFunction) {
  try {
    // A database error is not "signed out": it goes on to the error handler (500).
    const found = await findCookieUser(req, (userId) => prisma.user.findUnique({ where: { id: userId } }));
    if (!found) throw new HttpError(401, "AUTH_REQUIRED", "Authentication is required");
    req.user = found.user;
    next();
  } catch (error) {
    next(error);
  }
}
