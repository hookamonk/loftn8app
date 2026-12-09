import type { Response } from "express";

/**
 * In-memory SSE hub for guests, keyed by tableId. The bill/orders are shared
 * per table, so any change (staff accepts/prepares/delivers an order, confirms
 * a payment, acknowledges a call…) is broadcast to every guest currently
 * connected at that table. The client just refetches its feed on each ping —
 * instant updates with no page reload, polling stays only as a fallback.
 */

type Client = { tableId: number; sessionId: string; res: Response };

const clientsByTable = new Map<number, Set<Client>>();
/** Each visit's open streams, oldest first. */
const clientsBySession = new Map<string, Client[]>();
let heartbeat: NodeJS.Timeout | null = null;

const HEARTBEAT_MS = 25_000;
// A guest has the app open in a tab or two. More streams of one visit are
// dead connections the network has not reported yet (a phone that went to
// sleep), or someone opening them on purpose: the oldest one is closed.
const MAX_STREAMS_PER_SESSION = 4;
// A closed stream's browser waits this long before it reconnects, so a guest
// with more tabs than that does not make them take turns every few seconds.
const CLOSED_STREAM_RETRY_MS = 60_000;

function ensureHeartbeat() {
  if (heartbeat) return;
  heartbeat = setInterval(() => {
    for (const set of clientsByTable.values()) {
      for (const client of set) {
        try {
          client.res.write(`: ping ${Date.now()}\n\n`);
        } catch {
          // best-effort; close handler cleans up
        }
      }
    }
  }, HEARTBEAT_MS);
  heartbeat.unref?.();
}

function removeClient(client: Client) {
  const set = clientsByTable.get(client.tableId);
  if (set) {
    set.delete(client);
    if (set.size === 0) clientsByTable.delete(client.tableId);
  }
  const own = clientsBySession.get(client.sessionId);
  if (own) {
    const index = own.indexOf(client);
    if (index >= 0) own.splice(index, 1);
    if (own.length === 0) clientsBySession.delete(client.sessionId);
  }
}

export function addGuestClient(tableId: number, sessionId: string, res: Response): () => void {
  ensureHeartbeat();

  const client: Client = { tableId, sessionId, res };
  let set = clientsByTable.get(tableId);
  if (!set) {
    set = new Set();
    clientsByTable.set(tableId, set);
  }
  set.add(client);

  const own = clientsBySession.get(sessionId) ?? [];
  own.push(client);
  clientsBySession.set(sessionId, own);
  while (own.length > MAX_STREAMS_PER_SESSION) {
    const oldest = own[0];
    removeClient(oldest);
    try {
      oldest.res.write(`retry: ${CLOSED_STREAM_RETRY_MS}\n\n`);
      oldest.res.end();
    } catch {
      // already gone
    }
  }

  return () => removeClient(client);
}

/**
 * Tell every guest at `tableId` that something changed — they refetch the feed.
 * `reason` is informational only (for logging/debugging on the client).
 */
export function emitGuestEvent(tableId: number | null | undefined, reason: string) {
  if (typeof tableId !== "number") return;
  const set = clientsByTable.get(tableId);
  if (!set || set.size === 0) return;

  const frame = `event: guest\ndata: ${JSON.stringify({ reason, at: Date.now() })}\n\n`;
  for (const client of set) {
    try {
      client.res.write(frame);
    } catch {
      // best-effort; close handler cleans up
    }
  }
}
