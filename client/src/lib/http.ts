/**
 * The pieces both API clients (guest `api.ts`, staff `staffApi.ts`) share:
 * which answers are worth another try, how long to wait, and how a read is
 * kept out of every cache and recognised as "the same request".
 */

/** A sleeping or restarting backend — the only answers a read is retried on. */
export const RETRYABLE_STATUS = new Set([502, 503, 504]);

export function retryDelay(attempt: number) {
  return Math.min(1200 * attempt, 4000);
}

export function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** A unique query so no cache (browser, proxy) answers a read with old data. */
export function withNoStoreQuery(url: string) {
  const separator = url.includes("?") ? "&" : "?";
  return `${url}${separator}__ts=${Date.now()}`;
}

/** Two reads of the same URL with the same headers are one request. */
export function getRequestKey(url: string, extraHeaders: HeadersInit | undefined, venueSlug?: string) {
  const headers = {
    "Content-Type": "application/json",
    ...(venueSlug ? { "X-Venue-Slug": venueSlug } : {}),
    ...(extraHeaders || {}),
  };

  return JSON.stringify({
    url,
    method: "GET",
    headers: Object.entries(headers).sort(([left], [right]) => left.localeCompare(right)),
  });
}
