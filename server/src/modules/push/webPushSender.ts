import type { RequestHandler } from "express";
import webpush from "web-push";
import { z } from "zod";
import { env } from "../../config/env";
import { HttpError } from "../../utils/httpError";

/**
 * Shared web-push transport for staff AND guest notifications.
 *
 * Owns the VAPID setup, the per-send timeout, the single retry on transient
 * errors and the detection of dead endpoints (404 / 410). Who the recipients
 * are and what to do with a dead endpoint is decided by the caller. Also the
 * pieces both subscribe routes share (staff and guest).
 */

export type WebPushSubscriptionRow = {
  id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
};

type WebPushPayload = {
  title: string;
  body: string;
  url?: string;
  tag?: string;
  ts?: number;
  vibrate?: number[];
  requireInteraction?: boolean;
  renotify?: boolean;
  /** Tells the service worker which UI to use. Missing = staff (legacy). */
  audience?: "staff" | "guest";
  [key: string]: unknown;
};

type WebPushResult = { ok: number; failed: number; removed: number };

const SEND_TIMEOUT_MS = 10_000;
// Push providers occasionally return transient errors; one quick retry covers
// the common case without blocking the request.
const RETRYABLE_PUSH_STATUS = new Set([429, 500, 502, 503, 504]);
const DEFAULT_VIBRATE = [320, 140, 320, 140, 420];

let configured = false;

export function isWebPushConfigured() {
  return Boolean(env.VAPID_SUBJECT && env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY);
}

function ensureConfiguredOrThrow() {
  if (configured) return;

  const subject = env.VAPID_SUBJECT;
  const pub = env.VAPID_PUBLIC_KEY;
  const priv = env.VAPID_PRIVATE_KEY;

  if (!subject || !pub || !priv) {
    throw new Error("WebPush not configured: set VAPID_SUBJECT, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY");
  }

  webpush.setVapidDetails(subject, pub, priv);
  configured = true;
}

/** Subscriptions kept per staff account / per guest; older ones are dropped. */
export const MAX_PUSH_SUBSCRIPTIONS = 20;

// Endpoints of the real browser push services. Anything else is refused, so
// the server never posts to an address a client made up (SSRF).
// Chrome / Android / Samsung / Edge on Android: fcm (older ones: android);
// Firefox: mozilla; Safari / iOS: apple; Edge on Windows: WNS.
const PUSH_HOSTS = [
  "fcm.googleapis.com",
  "android.googleapis.com",
  "updates.push.services.mozilla.com",
  "web.push.apple.com",
];
const PUSH_HOST_SUFFIXES = [".push.apple.com", ".push.services.mozilla.com", ".notify.windows.com", ".wns.windows.com"];

function isAllowedPushEndpoint(endpoint: string) {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    console.warn("push endpoint rejected:", "(not a URL)");
    return false;
  }
  const host = url.hostname.toLowerCase();
  const allowed =
    url.protocol === "https:" &&
    !url.username &&
    !url.password &&
    (!url.port || url.port === "443") &&
    (PUSH_HOSTS.includes(host) || PUSH_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix)));
  // Host only — never the full URL or keys (the path is the device's token).
  if (!allowed) console.warn("push endpoint rejected:", host);
  return allowed;
}

/** Refuses an endpoint that is not a real browser push service. */
export function assertAllowedPushEndpoint(endpoint: string) {
  if (!isAllowedPushEndpoint(endpoint)) {
    throw new HttpError(400, "PUSH_ENDPOINT_INVALID", "Unsupported push endpoint");
  }
}

// A push service address is a few hundred characters; the keys are short base64.
const PushEndpoint = z.string().url().max(2048);

/** A browser's PushSubscription, as the staff and the guest app send it. */
export const PushSubscriptionSchema = z.object({
  endpoint: PushEndpoint,
  keys: z.object({
    p256dh: z.string().min(10).max(256),
    auth: z.string().min(10).max(256),
  }),
});

export const PushEndpointSchema = z.object({ endpoint: PushEndpoint });

/** GET …/vapid-public-key: the key browsers subscribe with. */
export const sendVapidPublicKey: RequestHandler = (_req, res) => {
  const key = env.VAPID_PUBLIC_KEY;
  if (!key) throw new HttpError(500, "VAPID_NOT_CONFIGURED", "VAPID_PUBLIC_KEY missing");
  res.json({ publicKey: key });
};

function uniqueTag(base: string) {
  return `${base}:${Date.now()}:${Math.random().toString(16).slice(2, 8)}`;
}

function sleep(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

async function sendOnce(s: WebPushSubscriptionRow, json: string) {
  // web-push's own socket timeout aborts the request (a Promise.race left the
  // request running in the background after "timing out").
  await webpush.sendNotification(
    { endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
    json,
    {
      TTL: 60 * 60 * 4,
      urgency: "high",
      timeout: SEND_TIMEOUT_MS,
    }
  );
}

export async function sendWebPush(
  subs: WebPushSubscriptionRow[],
  payload: WebPushPayload,
  opts: {
    /** Called for endpoints the provider reports as gone (404 / 410). */
    onGone: (sub: WebPushSubscriptionRow) => Promise<void>;
  }
): Promise<WebPushResult> {
  if (subs.length === 0) return { ok: 0, failed: 0, removed: 0 };

  ensureConfiguredOrThrow();

  let ok = 0;
  let failed = 0;
  let removed = 0;

  // Subscriptions saved before the endpoint check existed: one outside the
  // list is never posted to, but kept (the check logs its host) — a real
  // push service missing from the list must not lose its devices for good.
  const allowed = subs.filter((s) => isAllowedPushEndpoint(s.endpoint));
  failed += subs.length - allowed.length;

  const safePayload: WebPushPayload = {
    ...payload,
    ts: payload.ts ?? Date.now(),
    tag: payload.tag ?? uniqueTag("evt"),
    renotify: payload.renotify ?? true,
    requireInteraction: payload.requireInteraction ?? true,
    vibrate: payload.vibrate ?? DEFAULT_VIBRATE,
  };

  const json = JSON.stringify(safePayload);

  await Promise.all(
    allowed.map(async (s) => {
      try {
        await sendOnce(s, json);
        ok += 1;
      } catch (e: any) {
        const status = e?.statusCode;

        // Endpoint gone — drop it and don't retry.
        if (status === 404 || status === 410) {
          failed += 1;
          removed += 1;
          await opts.onGone(s).catch(() => {});
          console.warn("webpush dropped expired subscription", {
            status,
            endpoint: `${s.endpoint?.slice(0, 60)}...`,
          });
          return;
        }

        // Transient error or timeout — retry once after a short delay.
        if (status === undefined || RETRYABLE_PUSH_STATUS.has(status)) {
          try {
            await sleep(800);
            await sendOnce(s, json);
            ok += 1;
            return;
          } catch (e2: any) {
            failed += 1;
            console.warn("webpush failed after retry", {
              status: e2?.statusCode,
              endpoint: `${s.endpoint?.slice(0, 60)}...`,
              msg: e2?.message,
            });
            return;
          }
        }

        failed += 1;
        console.warn("webpush failed", {
          status,
          endpoint: `${s.endpoint?.slice(0, 60)}...`,
          msg: e?.message,
        });
      }
    })
  );

  return { ok, failed, removed };
}
