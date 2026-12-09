import { fetchJson, type ApiResult } from "@/lib/staffApi";
import { primeAlerts } from "@/lib/staffAlerts";
import {
  SW_URL,
  detectPlatform,
  ensureServiceWorker,
  hasPushApi,
  isAppleMobile,
  isIosThirdPartyBrowser,
  isStandaloneMode,
  urlBase64ToUint8Array,
  type PushPlatform,
} from "@/lib/pushPlatform";

export type PushState =
  /** Browser has no Push API at all (very old browser, or iOS < 16.4). */
  | { status: "unsupported"; platform: PushPlatform; reason: string }
  /** iOS/iPadOS in a Safari tab — Apple only allows push from a Home Screen app. */
  | { status: "ios-needs-install"; platform: "ios"; inSafari: boolean }
  /** The user (or the browser) blocked notifications. */
  | { status: "denied"; platform: PushPlatform }
  /** Server has no VAPID keys — push is disabled backend-side. */
  | { status: "server-not-configured"; platform: PushPlatform }
  /** Supported and allowed, but not subscribed yet. */
  | { status: "off"; platform: PushPlatform }
  /** Fully working. */
  | { status: "on"; platform: PushPlatform };

let cachedVapidKey: string | null = null;

async function getVapidKey(): Promise<ApiResult<{ publicKey: string }>> {
  if (cachedVapidKey) return { ok: true, data: { publicKey: cachedVapidKey } };

  const result = await fetchJson<{ publicKey: string }>("/staff/push/vapid-public-key");
  if (result.ok && result.data?.publicKey) cachedVapidKey = result.data.publicKey;
  return result;
}

async function subscribePush(sub: PushSubscription): Promise<ApiResult<{ ok: true }>> {
  const json = sub.toJSON();

  return fetchJson<{ ok: true }>("/staff/push/subscribe", {
    method: "POST",
    body: JSON.stringify({ endpoint: json.endpoint, keys: json.keys }),
  });
}

/**
 * Current, truthful push state for this device — drives the whole UI. Checks
 * the browser capability, the permission, the live subscription AND that the
 * server actually knows about it.
 */
export async function getPushState(): Promise<PushState> {
  const platform = detectPlatform();

  if (typeof window === "undefined") {
    return { status: "unsupported", platform, reason: "NO_WINDOW" };
  }

  // iOS refuses push outside a Home Screen app — check this BEFORE the generic
  // capability test, because iOS Safari does expose a (useless) PushManager.
  if (isAppleMobile() && !isStandaloneMode()) {
    return { status: "ios-needs-install", platform: "ios", inSafari: !isIosThirdPartyBrowser() };
  }

  if (!hasPushApi()) {
    return { status: "unsupported", platform, reason: "NO_PUSH_API" };
  }

  if (Notification.permission === "denied") {
    return { status: "denied", platform };
  }

  const key = await getVapidKey();
  if (!key.ok) {
    // 500 = keys missing on the server; anything else is a transient network
    // issue and shouldn't be reported as a misconfiguration.
    if (key.status === 500) return { status: "server-not-configured", platform };
    return { status: "off", platform };
  }

  if (Notification.permission !== "granted") {
    return { status: "off", platform };
  }

  const reg = await ensureServiceWorker();
  const sub = reg ? await reg.pushManager.getSubscription().catch(() => null) : null;
  if (!sub) return { status: "off", platform };

  const known = await fetchJson<{ ok: true; subscribed: boolean; count: number }>("/staff/push/me");
  if (known.ok && !known.data.subscribed) {
    // The browser has a subscription the server lost (DB reset, endpoint
    // pruned…) — re-register it silently instead of showing "off".
    await subscribePush(sub);
  }

  return { status: "on", platform };
}

type EnablePushResult =
  | { ok: true }
  | { ok: false; state: PushState }
  | { ok: false; error: string };

/**
 * Full opt-in flow. MUST be called directly from a user gesture (click/tap).
 *
 * Order matters: every synchronous capability check happens first, then the
 * permission prompt and the audio unlock are started BEFORE any await that
 * could outlive the gesture — Safari (and iOS in particular) drops the
 * "user activation" flag after the first awaited network call, which silently
 * turns requestPermission() into a no-op.
 */
export async function enablePush(): Promise<EnablePushResult> {
  const platform = detectPlatform();

  if (typeof window === "undefined") {
    return { ok: false, error: "NO_WINDOW" };
  }

  if (isAppleMobile() && !isStandaloneMode()) {
    return {
      ok: false,
      state: { status: "ios-needs-install", platform: "ios", inSafari: !isIosThirdPartyBrowser() },
    };
  }

  if (!hasPushApi()) {
    return { ok: false, state: { status: "unsupported", platform, reason: "NO_PUSH_API" } };
  }

  if (Notification.permission === "denied") {
    return { ok: false, state: { status: "denied", platform } };
  }

  // Both of these must START synchronously, while the gesture is still valid.
  const audioUnlock = primeAlerts();
  const permission =
    Notification.permission === "granted" ? "granted" : await Notification.requestPermission();

  await audioUnlock.catch(() => {});

  if (permission !== "granted") {
    return {
      ok: false,
      state: { status: permission === "denied" ? "denied" : "off", platform },
    };
  }

  const reg = await ensureServiceWorker();
  if (!reg) return { ok: false, error: "SW_REGISTRATION_FAILED" };

  let sub = await reg.pushManager.getSubscription().catch(() => null);

  if (!sub) {
    const keyRes = await getVapidKey();
    if (!keyRes.ok) {
      if (keyRes.status === 500) {
        return { ok: false, state: { status: "server-not-configured", platform } };
      }
      return { ok: false, error: keyRes.error };
    }

    try {
      sub = await subscribeOnce(reg, keyRes.data.publicKey);
    } catch (e) {
      return { ok: false, error: (e as { message?: string } | null)?.message || "SUBSCRIBE_FAILED" };
    }
  }

  const saveRes = await subscribePush(sub);
  if (!saveRes.ok) return { ok: false, error: saveRes.error };

  return { ok: true };
}

/** Ask the server to push a notification back to this staff member's devices. */
export async function sendTestPush(): Promise<ApiResult<{ sent: number; failed: number; removed: number }>> {
  return fetchJson<{ ok: true; sent: number; failed: number; removed: number }>("/staff/push/test-send", {
    method: "POST",
    body: JSON.stringify({}),
  }).then((r) =>
    r.ok ? { ok: true, data: { sent: r.data.sent, failed: r.data.failed, removed: r.data.removed } } : r
  );
}

/**
 * Detach this device from the staff account on sign-out, so a shared phone
 * stops receiving this account's alerts. The browser subscription itself is
 * kept (as for guests): the next staff member to sign in simply re-binds it.
 * Dropping it left a shared tablet without push until someone tapped «Включить».
 */
export async function unsubscribePushOnLogout(): Promise<void> {
  try {
    if (typeof window === "undefined" || !("serviceWorker" in navigator)) return;

    const reg =
      (await navigator.serviceWorker.getRegistration(SW_URL)) ||
      (await navigator.serviceWorker.getRegistration());
    if (!reg) return;

    const sub = await reg.pushManager.getSubscription();
    const endpoint = sub?.toJSON().endpoint;
    if (!endpoint) return;

    await fetchJson("/staff/push/unsubscribe", {
      method: "POST",
      body: JSON.stringify({ endpoint }),
    }).catch(() => {});
  } catch {
    // ignore — logout proceeds regardless
  }
}

// One pushManager.subscribe() at a time on this page (the launch re-bind and a
// «Включить» tap can meet): a second caller gets the first one's result.
let subscribing: Promise<PushSubscription> | null = null;

function subscribeOnce(reg: ServiceWorkerRegistration, publicKey: string): Promise<PushSubscription> {
  if (!subscribing) {
    subscribing = reg.pushManager
      .subscribe({ userVisibleOnly: true, applicationServerKey: urlBase64ToUint8Array(publicKey) })
      .finally(() => {
        subscribing = null;
      });
  }
  return subscribing;
}

/**
 * Re-attach this device's browser subscription to the current staff account.
 * Run on every dashboard launch: it repairs the common silent-failure cases
 * (shared phone, rotated subscription, server-side row pruned). Pass the
 * registration when the caller already has it (no second SW update check).
 * One run at a time: a second call while one runs gets that run.
 */
let rebinding: Promise<void> | null = null;

export function rebindPushIfPossible(registration?: ServiceWorkerRegistration | null): Promise<void> {
  if (!rebinding) {
    rebinding = rebindPush(registration).finally(() => {
      rebinding = null;
    });
  }
  return rebinding;
}

async function rebindPush(registration?: ServiceWorkerRegistration | null): Promise<void> {
  try {
    if (typeof window === "undefined" || !("serviceWorker" in navigator)) return;
    if (isAppleMobile() && !isStandaloneMode()) return;
    // Never asks for permission here: only a device that already allowed it.
    if (!hasPushApi() || Notification.permission !== "granted") return;

    const reg = registration ?? (await ensureServiceWorker());
    if (!reg) return;

    let sub = await reg.pushManager.getSubscription();
    if (!sub) {
      // Allowed, but this browser has no subscription (dropped by an older
      // sign-out, or by the browser itself): subscribe again, silently.
      const key = await getVapidKey();
      if (!key.ok || !key.data?.publicKey) return;
      sub = await subscribeOnce(reg, key.data.publicKey);
    }

    await subscribePush(sub);
  } catch {
    // ignore — the «Включить» button stays as the manual way
  }
}

/**
 * Station screen: an order already on screen no longer needs its lock-screen
 * notification — staff ones stay until dismissed and would pile up all shift.
 * Fresh ones are left alone, so their sound is never cut short.
 */
export async function closeSeenTicketNotifications(minAgeMs: number): Promise<void> {
  try {
    if (!("serviceWorker" in navigator)) return;
    const reg = await navigator.serviceWorker.getRegistration(SW_URL);
    if (!reg) return;
    const now = Date.now();
    for (const n of await reg.getNotifications()) {
      // Safari gets a tag of its own per alert; the worker keeps the server's in data.
      const data = (n.data ?? {}) as { tag?: string; ts?: number };
      if (!(data.tag ?? n.tag).startsWith("ticket")) continue;
      if (typeof data.ts === "number" && now - data.ts < minAgeMs) continue;
      n.close();
    }
  } catch {
    // not supported — the notifications just stay
  }
}
