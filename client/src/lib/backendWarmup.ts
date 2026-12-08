"use client";

import { sleep } from "@/lib/http";

const HEALTH_URL = "/api/health";
const WARM_TTL_MS = 45_000;

let lastWarmAt = 0;
let inFlight: Promise<void> | null = null;

async function pingHealth() {
  const res = await fetch(HEALTH_URL, {
    method: "GET",
    credentials: "include",
    cache: "no-store",
  });

  if (!res.ok) {
    throw new Error(`HEALTH_${res.status}`);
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
    for (let attempt = 1; attempt <= 6; attempt += 1) {
      try {
        await pingHealth();
        lastWarmAt = Date.now();
        return;
      } catch {
        if (attempt < 6) {
          await sleep(750 * attempt);
          continue;
        }
      }
    }
  })();

  try {
    await inFlight;
  } finally {
    inFlight = null;
  }
}
