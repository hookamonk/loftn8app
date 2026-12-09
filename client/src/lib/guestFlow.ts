"use client";

import type { VenueSlug } from "@/lib/venue";

const ANON_BYPASS_AUTH_ONCE_KEY = "loftn8AnonBypassAuthOnce";

// Reading window.sessionStorage itself throws when storage is blocked (Safari
// with cookies off, some in-app browsers) — every access stays inside a try.
function canUseSessionStorage() {
  return typeof window !== "undefined";
}

export function markAnonBypassAuthOnce() {
  if (!canUseSessionStorage()) return;

  try {
    window.sessionStorage.setItem(ANON_BYPASS_AUTH_ONCE_KEY, "1");
  } catch {
    // ignore storage failures
  }
}

export function consumeAnonBypassAuthOnce() {
  if (!canUseSessionStorage()) return false;

  try {
    if (window.sessionStorage.getItem(ANON_BYPASS_AUTH_ONCE_KEY) !== "1") {
      return false;
    }

    window.sessionStorage.removeItem(ANON_BYPASS_AUTH_ONCE_KEY);
    return true;
  } catch {
    return false;
  }
}

// Why the guest's visit just ended, for the thank-you on the home screen:
// "paid" — the table was paid and closed; "ended" — closed for another reason.
const VISIT_ENDED_KEY = "loftn8VisitEnded";
export type VisitEnded = "paid" | "ended";

export function markVisitEnded(reason: VisitEnded) {
  if (!canUseSessionStorage()) return;

  try {
    // A paid visit is never downgraded to a plain "ended".
    if (reason === "ended" && window.sessionStorage.getItem(VISIT_ENDED_KEY) === "paid") return;
    window.sessionStorage.setItem(VISIT_ENDED_KEY, reason);
  } catch {
    // ignore storage failures
  }
}

export function consumeVisitEnded(): VisitEnded | null {
  if (!canUseSessionStorage()) return null;

  try {
    const value = window.sessionStorage.getItem(VISIT_ENDED_KEY);
    window.sessionStorage.removeItem(VISIT_ENDED_KEY);
    return value === "paid" || value === "ended" ? value : null;
  } catch {
    return null;
  }
}

// The last e-mail that signed in on this device: a returning guest whose
// session expired gets «Sign in» with it filled in instead of «Register».
// An explicit sign-out forgets it (a shared phone must not offer it to the next guest).
const LAST_EMAIL_KEY = "loftn8LastGuestEmail";

export function readLastEmail() {
  try {
    return window.localStorage.getItem(LAST_EMAIL_KEY) ?? "";
  } catch {
    return "";
  }
}

export function rememberEmail(value: string | null | undefined) {
  try {
    if (value) window.localStorage.setItem(LAST_EMAIL_KEY, value);
  } catch {
    // storage unavailable — nothing to remember
  }
}

export function forgetLastEmail() {
  try {
    window.localStorage.removeItem(LAST_EMAIL_KEY);
  } catch {
    // storage unavailable — nothing to forget
  }
}

/**
 * Every table link (`/b/<venue>/t/<table>`, `/<venue>/tables/<table>`) opens
 * the table through the one table page, `/t/<table>?v=<venue>`: the venue in
 * the link is the only truth, nothing an older visit left on the phone.
 * `guest=1` (menu without an account) is passed on.
 */
export function tableEntryHref(tableCode: string, venueSlug: VenueSlug, guest: boolean) {
  const query = new URLSearchParams({ v: venueSlug });
  if (guest) query.set("guest", "1");
  return `/t/${encodeURIComponent(tableCode)}?${query.toString()}`;
}
