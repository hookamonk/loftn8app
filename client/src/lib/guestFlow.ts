"use client";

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
