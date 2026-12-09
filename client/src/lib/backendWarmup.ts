"use client";

import { sleep } from "@/lib/http";

const HEALTH_URL = "/api/health";
const WARM_TTL_MS = 45_000;
// A write waits for this check: a ping that hangs is cut off, and after a few
// tries the write goes out anyway (and fails or waits on its own).
const PING_TIMEOUT_MS = 4000;
const MAX_PINGS = 3;

let lastWarmAt = 0;
let inFlight: Promise<void> | null = null;

async function pingHealth() {
  const timeout = new AbortController();
  const timer = window.setTimeout(() => timeout.abort(), PING_TIMEOUT_MS);
  try {
    const res = await fetch(HEALTH_URL, {
      method: "GET",
      credentials: "include",
      cache: "no-store",
      signal: timeout.signal,
    });
    if (!res.ok) throw new Error(`HEALTH_${res.status}`);
  } finally {
    window.clearTimeout(timer);
  }
}

/**
 * The API just answered: it is up. Writes skip the extra /health round-trip
 * for the next while (see ensureBackendWarm).
 */
export function markBackendWarm() {
  lastWarmAt = Date.now();
}

export async function ensureBackendWarm() {
  if (typeof window === "undefined") return;

  const now = Date.now();
  if (now - lastWarmAt < WARM_TTL_MS) return;

  if (inFlight) {
    await inFlight;
    return;
  }

  inFlight = (async () => {
    for (let attempt = 1; attempt <= MAX_PINGS; attempt += 1) {
      try {
        await pingHealth();
        lastWarmAt = Date.now();
        return;
      } catch {
        if (attempt < MAX_PINGS) await sleep(750 * attempt);
      }
    }
  })();

  try {
    await inFlight;
  } finally {
    inFlight = null;
  }
}
