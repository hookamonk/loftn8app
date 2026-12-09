import { prisma } from "../../db/prisma";
import type { MenuSection, Prisma, StaffRole } from "@prisma/client";
import { publicVenueSlug } from "../../config/venues";
import { emitStaffEvent } from "./staffEvents";
import { isStationRole, rolesForCallType } from "./roles";
import { isWebPushConfigured, sendWebPush, type WebPushSubscriptionRow } from "../push/webPushSender";
import { toPublicTable } from "./tableView";
import { staffCallMessage } from "../calls/hookahReasons";

export type PushPayload = {
  title: string;
  body: string;
  url?: string;
  tag?: string;
  ts?: number;
  kind?:
    | "ORDER_CREATED"
    | "CALL_CREATED"
    | "GUEST_MESSAGE"
    | "PAYMENT_REQUESTED"
    | "TICKET_NEW"
    | "TICKET_REMINDER"
    | "TICKET_READY"
    | "TICKET_CANCELLED";
  message?: string;
  tableCode?: string;
  /** Hookah or drinks: the bar tablet sounds them differently. */
  station?: MenuSection;
  venueId?: number;
  venueSlug?: string;
  vibrate?: number[];
  requireInteraction?: boolean;
  renotify?: boolean;
};

function trimMessage(message?: string | null, max = 120) {
  const normalized = String(message ?? "")
    .trim()
    .replace(/\s+/g, " ");

  if (!normalized) return null;
  if (normalized.length <= max) return normalized;
  return `${normalized.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

/** A call's message as the staff alert shows it (Russian hookah reasons, one short line). */
function normalizeCallMessage(type: "WAITER" | "HOOKAH" | "BILL" | "HELP", message?: string | null) {
  return trimMessage(staffCallMessage(type, message), 110);
}

// Who is alerted by a guest's bill (or a change of how they pay).
const PAYMENT_ALERT_ROLES: StaffRole[] = ["WAITER", "MANAGER"];

// What an alert says about the table: «Стол 5» and the venue.
const alertTableSelect = {
  venueId: true,
  code: true,
  label: true,
  venue: { select: { slug: true } },
} satisfies Prisma.TableSelect;

// Staff payloads are explicitly tagged so the shared service worker (which
// also serves guests) keeps rendering them exactly as before.
async function sendToSubscriptions(subs: WebPushSubscriptionRow[], payload: PushPayload) {
  return sendWebPush(
    subs,
    { ...payload, audience: "staff" },
    {
      onGone: async (s) => {
        await prisma.staffPushSubscription.delete({ where: { id: s.id } }).catch(() => {});
      },
    }
  );
}

export async function pushToStaff(staffId: string, payload: PushPayload) {
  // No VAPID keys: pushes are off (SSE + polling still work) — not an error.
  if (!isWebPushConfigured()) return { sent: 0, failed: 0, removed: 0 };

  const subs = await prisma.staffPushSubscription.findMany({
    where: { staffId },
    select: { id: true, endpoint: true, p256dh: true, auth: true },
  });

  if (subs.length === 0) return { sent: 0, failed: 0, removed: 0 };

  const r = await sendToSubscriptions(subs, payload);
  return { sent: r.ok, failed: r.failed, removed: r.removed };
}

export async function pushToVenueRoles(
  venueId: number,
  roles: StaffRole[],
  payload: PushPayload,
  opts?: { exceptDevice?: string | null }
) {
  if (!isWebPushConfigured()) return { sent: 0, failed: 0, removed: 0 };

  const staff = await prisma.staffUser.findMany({
    where: { venueId, isActive: true, role: { in: roles } },
    select: { id: true },
  });

  const staffIds = staff.map((x) => x.id);
  if (staffIds.length === 0) return { sent: 0, failed: 0, removed: 0 };

  const all = await prisma.staffPushSubscription.findMany({
    where: { venueId, staffId: { in: staffIds } },
    select: { id: true, endpoint: true, p256dh: true, auth: true, deviceId: true },
  });
  // The device that caused the event gets no push about its own action.
  const except = opts?.exceptDevice;
  const subs = except ? all.filter((s) => s.deviceId !== except) : all;

  if (subs.length === 0) return { sent: 0, failed: 0, removed: 0 };

  const r = await sendToSubscriptions(subs, payload);
  return { sent: r.ok, failed: r.failed, removed: r.removed };
}

/**
 * What a call sounds like on staff screens — one rule for the live alert, the
 * push and the screens' own check, so they always agree.
 */
export function callAlertKind(type: "WAITER" | "HOOKAH" | "BILL" | "HELP", message?: string | null) {
  // "Call the waiter" from the guest menu IS the request to order.
  if (type === "WAITER") return "ORDER_CREATED" as const;
  if (type === "HELP" && normalizeCallMessage(type, message)) return "GUEST_MESSAGE" as const;
  return "CALL_CREATED" as const;
}

export async function notifyCallCreated(callId: string) {
  const call = await prisma.staffCall.findUnique({
    where: { id: callId },
    select: {
      id: true,
      type: true,
      message: true,
      table: { select: alertTableSelect },
    },
  });
  if (!call) {
    console.warn("notifyCallCreated: call not found", { callId });
    return;
  }

  const venueId = call.table.venueId;
  // «Стол 5», as on the staff screens — not the internal code «T5».
  const tableCode = toPublicTable(call.table).code;
  const venueSlug = publicVenueSlug(call.table.venue.slug);

  const messagePreview = normalizeCallMessage(call.type, call.message);
  // The SSE alert and the push use the SAME kind, so the in-app alert plays
  // the right tone (a guest message sounds different from a service call).
  const alertKind = callAlertKind(call.type, call.message);
  const isOrderRequest = alertKind === "ORDER_CREATED";
  const isMessageOnly = alertKind === "GUEST_MESSAGE";

  const roles = rolesForCallType(call.type);
  // The bar tablet sounds a hookah call as a hookah.
  const station: MenuSection | undefined = call.type === "HOOKAH" ? "HOOKAH" : undefined;

  emitStaffEvent(venueId, {
    kind: alertKind,
    tableCode,
    tag: `call_new:${call.id}`,
    station,
    roles,
  });
  emitStaffEvent(venueId, { kind: "DATA_CHANGED" });

  const kind =
    call.type === "HOOKAH"
      ? "Нужен кальянщик"
      : call.type === "BILL"
      ? "Запрос оплаты"
      : "Нужна помощь";
  const title = isOrderRequest
    ? "Новый заказ"
    : isMessageOnly
    ? "Сообщение от гостя"
    : "Новый вызов";
  const body = isOrderRequest
    ? `Стол ${tableCode} готов заказать`
    : isMessageOnly
    ? `Стол ${tableCode} • ${messagePreview}`
    : messagePreview
    ? `${kind} • Стол ${tableCode} • ${messagePreview}`
    : `${kind} • Стол ${tableCode}`;

  const payload: PushPayload = {
    title,
    body,
    url: isOrderRequest ? "/staff/orders" : "/staff/calls",
    tag: `call_new:${call.id}`,
    ts: Date.now(),
    kind: alertKind,
    message: messagePreview ?? undefined,
    tableCode,
    station,
    venueId,
    venueSlug,
    vibrate: isMessageOnly ? [420, 140, 420, 140, 560] : [320, 140, 320, 140, 420],
  };

  // A station tablet opens its own station screen, everyone else Calls.
  const stations = roles.filter(isStationRole);
  await Promise.all([
    pushToVenueRoles(venueId, roles.filter((role) => !isStationRole(role)), payload),
    stations.length ? pushToVenueRoles(venueId, stations, { ...payload, url: "/staff/station" }) : null,
  ]);
}

export async function notifyPaymentRequested(paymentRequestId: string, opts?: { exceptDevice?: string | null }) {
  const pr = await prisma.paymentRequest.findUnique({
    where: { id: paymentRequestId },
    select: {
      id: true,
      status: true,
      method: true,
      tableId: true,
      table: { select: alertTableSelect },
    },
  });
  if (!pr) {
    console.warn("notifyPaymentRequested: payment request not found", { paymentRequestId });
    return;
  }
  if (pr.status !== "PENDING") return;
  const venueSlug = publicVenueSlug(pr.table.venue.slug);
  const tableCode = toPublicTable(pr.table).code;

  emitStaffEvent(pr.table.venueId, {
    kind: "PAYMENT_REQUESTED",
    tableCode,
    tag: `payment_pending:${pr.id}`,
    roles: PAYMENT_ALERT_ROLES,
    exceptDevice: opts?.exceptDevice,
  });
  emitStaffEvent(pr.table.venueId, { kind: "DATA_CHANGED" });

  await pushToVenueRoles(pr.table.venueId, PAYMENT_ALERT_ROLES, {
    title: "Запрос оплаты",
    body: `${pr.method === "CARD" ? "Карта" : "Наличные"} • Стол ${tableCode}`,
    url: `/staff/tables/${pr.tableId}`,
    tag: `payment_pending:${pr.id}`,
    ts: Date.now(),
    kind: "PAYMENT_REQUESTED",
    tableCode,
    venueId: pr.table.venueId,
    venueSlug,
    vibrate: [280, 120, 280, 120, 460],
  }, { exceptDevice: opts?.exceptDevice });
}

// The guest switched card ↔ cash on an in-flight payment — let the team know so
// whoever's heading over brings the right thing (terminal vs. cash).
export async function notifyPaymentMethodChanged(paymentRequestId: string) {
  const pr = await prisma.paymentRequest.findUnique({
    where: { id: paymentRequestId },
    select: {
      id: true,
      status: true,
      method: true,
      tableId: true,
      table: { select: alertTableSelect },
    },
  });
  if (!pr || pr.status !== "PENDING") return;

  const tableCode = toPublicTable(pr.table).code;
  const venueSlug = publicVenueSlug(pr.table.venue.slug);

  emitStaffEvent(pr.table.venueId, {
    kind: "PAYMENT_REQUESTED",
    tableCode,
    tag: `payment_method:${pr.id}`,
    roles: PAYMENT_ALERT_ROLES,
  });
  emitStaffEvent(pr.table.venueId, { kind: "DATA_CHANGED" });

  await pushToVenueRoles(pr.table.venueId, PAYMENT_ALERT_ROLES, {
    title: "Способ оплаты изменён",
    body: `Стол ${tableCode} • теперь ${pr.method === "CARD" ? "Карта" : "Наличные"}`,
    url: `/staff/tables/${pr.tableId}`,
    tag: `payment_method:${pr.id}`,
    ts: Date.now(),
    kind: "PAYMENT_REQUESTED",
    tableCode,
    venueId: pr.table.venueId,
    venueSlug,
    vibrate: [200, 100, 200],
  });
}
