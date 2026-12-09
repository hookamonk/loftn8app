import { ensureBackendWarm, markBackendWarm } from "@/lib/backendWarmup";
import { getStoredVenueSlug } from "@/lib/venue";
import { RETRYABLE_STATUS, getRequestKey, retryDelay, sleep, withNoStoreQuery } from "@/lib/http";

const API = "/api";

type FetchOptions = Omit<RequestInit, "headers"> & {
  headers?: Record<string, string>;
};

// A read that hangs (lost packet on venue Wi-Fi) is cut off and retried — it
// must never freeze a screen until the browser gives up on its own (~30 s+).
const GET_TIMEOUT_MS = 8000;

/**
 * A failed API call. `message` is the server's text; `code` is the stable
 * error code ("PASSWORD_INVALID", …) that screens translate into the guest's
 * language (lib/guestErrors.ts).
 */
export class ApiError extends Error {
  code: string | null;
  status: number;

  constructor(message: string, code: string | null, status: number) {
    super(message);
    this.name = "ApiError";
    this.code = code;
    this.status = status;
  }
}

/**
 * A guest request was refused with 401 AUTH_REQUIRED: the account cookie is no
 * longer valid (e.g. the password was changed on another device). AuthProvider
 * listens and asks /auth/guest/me who is signed in.
 */
export const GUEST_AUTH_LOST_EVENT = "loftn8:guest-auth-lost";

const inFlightGetRequests = new Map<string, Promise<unknown>>();

export async function api<T>(path: string, options: FetchOptions = {}): Promise<T> {
  const base = API.replace(/\/$/, "");
  const baseUrl = `${base}${path.startsWith("/") ? path : `/${path}`}`;

  const method = String(options.method ?? "GET").toUpperCase();
  const maxAttempts = method === "GET" ? 3 : 1;
  // No venue chosen yet (no QR scanned): no header — the server never guesses one.
  const venueSlug = typeof window !== "undefined" ? (getStoredVenueSlug() ?? undefined) : undefined;

  if (method !== "GET") {
    await ensureBackendWarm();
  }

  if (method === "GET") {
    const key = getRequestKey(baseUrl, options.headers, venueSlug);
    const existing = inFlightGetRequests.get(key) as Promise<T> | undefined;
    if (existing) {
      return existing;
    }

    const pending = (async () => {
      try {
        return await performRequest<T>(baseUrl, options, maxAttempts, venueSlug);
      } finally {
        inFlightGetRequests.delete(key);
      }
    })();

    inFlightGetRequests.set(key, pending);
    return pending;
  }

  return performRequest<T>(baseUrl, options, maxAttempts, venueSlug);
}

async function performRequest<T>(
  url: string,
  options: FetchOptions,
  maxAttempts: number,
  venueSlug?: string
): Promise<T> {
  const isGet = String(options.method ?? "GET").toUpperCase() === "GET";
  let lastError: Error | null = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    // Reads only: a hung read is cut off and retried. A write is never cut off
    // (it may already have reached the server).
    const timeout = isGet && !options.signal ? new AbortController() : null;
    const timer = timeout ? window.setTimeout(() => timeout.abort(), GET_TIMEOUT_MS) : null;

    let res: Response;
    let data: unknown;
    try {
      const requestUrl = isGet ? withNoStoreQuery(url) : url;
      res = await fetch(requestUrl, {
        ...options,
        ...(timeout ? { signal: timeout.signal } : {}),
        cache: "no-store",
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": "no-cache, no-store, max-age=0",
          Pragma: "no-cache",
          ...(venueSlug ? { "X-Venue-Slug": venueSlug } : {}),
          ...(options.headers ?? {}),
        },
        credentials: "include",
      });

      const contentType = res.headers.get("content-type") || "";
      data = contentType.includes("application/json") ? await res.json() : await res.text();
    } catch (error) {
      // No answer at all: network down, or the read was cut off.
      const timedOut = Boolean(timeout?.signal.aborted);
      lastError = new ApiError(
        timedOut ? "Request timed out" : error instanceof Error && error.message ? error.message : "Request failed",
        timedOut ? "TIMEOUT" : "NETWORK_ERROR",
        0
      );

      if (attempt < maxAttempts) {
        // A cut-off read is retried right away; a real network error waits a bit.
        await sleep(timedOut ? 150 : retryDelay(attempt));
        continue;
      }
      break;
    } finally {
      if (timer !== null) window.clearTimeout(timer);
    }

    if (!res.ok) {
      const body = typeof data === "object" && data ? (data as { message?: unknown; error?: unknown }) : null;
      const msg = body && "message" in body ? String(body.message) : `HTTP ${res.status}`;
      const code = body && typeof body.error === "string" ? body.error : null;
      const apiError = new ApiError(msg, code, res.status);
      if (res.status === 401 && code === "AUTH_REQUIRED") {
        window.dispatchEvent(new Event(GUEST_AUTH_LOST_EVENT));
      }

      // Only a sleeping / restarting backend is worth another try (reads only);
      // any other answer (4xx) is final and goes straight to the screen.
      if (attempt < maxAttempts && RETRYABLE_STATUS.has(res.status)) {
        lastError = apiError;
        await sleep(retryDelay(attempt));
        continue;
      }

      throw apiError;
    }

    markBackendWarm();
    return data as T;
  }

  throw lastError ?? new Error("Request failed");
}
