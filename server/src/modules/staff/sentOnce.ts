/**
 * «Отправить заказ» whose answer was lost (the phone's connection dropped
 * after the order was saved): the same order sent again with the same key gets
 * the first result back — no second order for the kitchen or the bill. Kept in
 * memory: the server runs as a single instance (as the guest-session expiry
 * throttle assumes), and such a resend comes within minutes.
 */
const KEEP_MS = 15 * 60_000;
const results = new Map<string, { at: number; value: Promise<unknown> }>();

/** `repeat`: this key was already done (or is being done) — `value` is that first result. */
export async function runOnce<T>(key: string | null, run: () => Promise<T>): Promise<{ value: T; repeat: boolean }> {
  if (!key) return { value: await run(), repeat: false };
  const now = Date.now();
  for (const [known, entry] of results) {
    if (now - entry.at > KEEP_MS) results.delete(known);
  }
  const earlier = results.get(key);
  if (earlier) return { value: (await earlier.value) as T, repeat: true };

  const value = run();
  results.set(key, { at: now, value });
  // A refused order (table closed, dish no longer sold) may be sent again.
  value.catch(() => results.delete(key));
  return { value: await value, repeat: false };
}
