import type { Prisma } from "@prisma/client";
import bcrypt from "bcryptjs";

/**
 * What the auth and account routes share about a guest account: how an
 * address is compared, which fields are loaded and what the app is sent.
 */

export function normalizeEmail(raw?: unknown) {
  const value = String(raw ?? "")
    .trim()
    .toLowerCase();
  return value.length ? value : null;
}

/** `sessionVersion` signs the cookie (see userCookie.ts); serializeUser never sends it. */
export const publicUserSelect = {
  id: true,
  name: true,
  email: true,
  phone: true,
  cardNumber: true,
  role: true,
  privacyAcceptedAt: true,
  sessionVersion: true,
} as const;

export type PublicUser = Prisma.UserGetPayload<{ select: typeof publicUserSelect }>;

export function serializeUser(user: PublicUser) {
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    phone: user.phone,
    cardNumber: user.cardNumber,
    role: user.role,
    privacyAcceptedAt: user.privacyAcceptedAt,
  };
}

/**
 * The password as typed now, plus the two slips phones make: a stray space at
 * the end, and the first letter capitalised (or not) by the keyboard. The
 * same leniency big sites use; it does not weaken a real password.
 */
function passwordCandidates(raw: string) {
  const flipFirst = (value: string) => {
    const first = value.charAt(0);
    const flipped = first === first.toUpperCase() ? first.toLowerCase() : first.toUpperCase();
    return flipped + value.slice(1);
  };
  const out = new Set<string>([raw]);
  const trimmed = raw.trim();
  if (trimmed) out.add(trimmed);
  for (const value of [raw, trimmed]) if (value) out.add(flipFirst(value));
  return Array.from(out);
}

/** Sign-in and the current-password check of a password change accept the same typing. */
export async function passwordMatches(raw: string, hash: string) {
  for (const candidate of passwordCandidates(raw)) {
    if (await bcrypt.compare(candidate, hash)) return true;
  }
  return false;
}
