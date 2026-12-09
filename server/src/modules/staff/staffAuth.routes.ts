import { Router } from "express";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import bcrypt from "bcryptjs";
import { prisma } from "../../db/prisma";
import { validate } from "../../middleware/validate";
import { asyncHandler } from "../../utils/asyncHandler";
import { HttpError } from "../../utils/httpError";
import { clearStaffCookie, issueStaffSession, requireStaffAuth } from "./staff.middleware";
import { publicVenueSlug, venueNameBySlug } from "../../config/venues";
import { rateLimit } from "../../middleware/rateLimit";

export const staffAuthRouter = Router();

// Everyone at a venue shares its Wi-Fi address (and every request reaches us
// through the site's proxy), and a shift starts with a dozen logins at once —
// so the address gets a generous ceiling, while password guessing is stopped
// by counting failed attempts (below).
const staffLoginLimiter = rateLimit({
  windowMs: 15 * 60_000,
  max: 600,
  keyPrefix: "staff-login",
  message: "Слишком много попыток входа. Подождите 15 минут.",
});

// Failed logins are counted twice: per address + login, which is what a
// mistyping venue meets first (the whole venue is one address), and per
// account across all addresses, which stops a guesser who spreads over many.
// The account count is kept only for logins that exist, so it holds at most
// one entry per staff account; the address count is bounded below.
const FAILED_WINDOW_MS = 15 * 60_000;
const FAILED_MAX_PER_ADDRESS = 10;
const FAILED_MAX_PER_ACCOUNT = 30;
const FAILED_ADDRESS_KEYS_MAX = 5000;
const TOO_MANY_FAILURES = "Слишком много неудачных попыток. Подождите 15 минут.";

type FailureCounts = Map<string, { count: number; resetAt: number }>;
const failedByAddress: FailureCounts = new Map();
const failedByAccount: FailureCounts = new Map();

function failures(counts: FailureCounts, key: string, now: number) {
  const entry = counts.get(key);
  if (!entry) return 0;
  if (entry.resetAt <= now) {
    counts.delete(key);
    return 0;
  }
  return entry.count;
}

function noteFailure(counts: FailureCounts, key: string, now: number) {
  const entry = counts.get(key);
  if (!entry || entry.resetAt <= now) {
    counts.set(key, { count: 1, resetAt: now + FAILED_WINDOW_MS });
  } else {
    entry.count += 1;
  }
}

function pruneAddressFailures(now: number) {
  if (failedByAddress.size <= FAILED_ADDRESS_KEYS_MAX) return;
  for (const [key, entry] of failedByAddress) if (entry.resetAt <= now) failedByAddress.delete(key);
  // Still full of fresh entries: drop the oldest (the account count still holds).
  for (const key of failedByAddress.keys()) {
    if (failedByAddress.size <= FAILED_ADDRESS_KEYS_MAX) break;
    failedByAddress.delete(key);
  }
}

// Compared against when the login does not exist (or is disabled), so the
// answer takes as long as a wrong password: the timing tells nothing. Same
// cost as the stored staff hashes (prisma/staffAccounts.ts).
const UNKNOWN_LOGIN_HASH = bcrypt.hashSync(randomUUID(), 10);

const LoginSchema = z.object({
  username: z.string().min(3).max(64),
  password: z.string().min(4).max(200),
});

staffAuthRouter.post(
  "/login",
  staffLoginLimiter,
  validate(LoginSchema),
  asyncHandler(async (req, res) => {
    const body = req.body as z.infer<typeof LoginSchema>;
    const username = body.username.trim();
    const password = body.password;
    const now = Date.now();

    const addressKey = `${req.ip ?? "unknown"}|${username.toLowerCase()}`;
    if (failures(failedByAddress, addressKey, now) >= FAILED_MAX_PER_ADDRESS) {
      throw new HttpError(429, "RATE_LIMITED", TOO_MANY_FAILURES);
    }

    // Logins are typed on phones — ignore letter case.
    const staff = await prisma.staffUser.findFirst({
      where: { username: { equals: username, mode: "insensitive" } },
      include: { venue: { select: { slug: true } } },
    });
    if (staff && failures(failedByAccount, staff.id, now) >= FAILED_MAX_PER_ACCOUNT) {
      throw new HttpError(429, "RATE_LIMITED", TOO_MANY_FAILURES);
    }

    // Always one bcrypt compare, whether or not the login exists.
    const matches = await bcrypt.compare(password, staff?.passwordHash ?? UNKNOWN_LOGIN_HASH);
    if (!staff || !staff.isActive || !matches) {
      noteFailure(failedByAddress, addressKey, now);
      pruneAddressFailures(now);
      if (staff) noteFailure(failedByAccount, staff.id, now);
      throw new HttpError(401, "STAFF_LOGIN_FAILED", "Invalid credentials");
    }
    // The account count is left to expire: a colleague logging in must not
    // hand a guesser a fresh allowance.
    failedByAddress.delete(addressKey);

    // Every account belongs to exactly one venue. The venue picked on the
    // login screen is only a hint: with valid credentials the account signs in
    // to its own venue (the response tells the client which), instead of
    // failing because a different venue happened to be highlighted.
    issueStaffSession(res, staff);

    res.json({
      ok: true,
      staff: {
        id: staff.id,
        role: staff.role,
        venueId: staff.venueId,
        venueSlug: publicVenueSlug(staff.venue.slug),
        venueName: venueNameBySlug(staff.venue.slug),
        username: staff.username,
      },
    });
  })
);

staffAuthRouter.get(
  "/me",
  requireStaffAuth,
  asyncHandler(async (req, res) => {
    const staff = await prisma.staffUser.findUnique({
      where: { id: req.staff!.staffId },
      include: { venue: { select: { slug: true, name: true } } },
    });
    res.json({
      ok: true,
      staff: staff
        ? {
            id: staff.id,
            role: staff.role,
            venueId: staff.venueId,
            venueSlug: publicVenueSlug(staff.venue.slug),
            venueName: venueNameBySlug(staff.venue.slug),
            username: staff.username,
          }
        : null,
    });
  })
);

staffAuthRouter.post(
  "/logout",
  asyncHandler(async (_req, res) => {
    clearStaffCookie(res);
    res.json({ ok: true });
  })
);
