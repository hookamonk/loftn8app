import { Router } from "express";
import { z } from "zod";
import { prisma } from "../../db/prisma";
import { asyncHandler } from "../../utils/asyncHandler";
import { validate } from "../../middleware/validate";
import { staffDeviceOf } from "./staffDevice";
import { requireStaffAuth } from "./staff.middleware";
import { pushToStaff } from "./push.service";
import { rateLimit } from "../../middleware/rateLimit";
import {
  MAX_PUSH_SUBSCRIPTIONS,
  PushEndpointSchema,
  PushSubscriptionSchema,
  assertAllowedPushEndpoint,
  sendVapidPublicKey,
} from "../push/webPushSender";

export const staffPushRouter = Router();

// The service worker also asks it here when the browser rotates a guest's subscription.
staffPushRouter.get("/vapid-public-key", sendVapidPublicKey);

staffPushRouter.post(
  "/subscribe",
  requireStaffAuth,
  validate(PushSubscriptionSchema),
  asyncHandler(async (req, res) => {
    const sub = req.body as z.infer<typeof PushSubscriptionSchema>;
    const staffId = req.staff!.staffId;
    const venueId = req.staff!.venueId;
    const ua = String(req.headers["user-agent"] ?? "");
    // Re-subscribing from the service worker has no device id: keep the one we have.
    const deviceId = staffDeviceOf(req);

    assertAllowedPushEndpoint(sub.endpoint);

    await prisma.staffPushSubscription.upsert({
      where: { endpoint: sub.endpoint },
      update: {
        staffId,
        venueId,
        p256dh: sub.keys.p256dh,
        auth: sub.keys.auth,
        userAgent: ua,
        ...(deviceId ? { deviceId } : {}),
      },
      create: {
        staffId,
        venueId,
        endpoint: sub.endpoint,
        p256dh: sub.keys.p256dh,
        auth: sub.keys.auth,
        userAgent: ua,
        deviceId,
      },
    });

    // A shared login on many phones: keep its newest subscriptions only.
    const stale = await prisma.staffPushSubscription.findMany({
      where: { staffId },
      orderBy: [{ updatedAt: "desc" }, { createdAt: "desc" }],
      skip: MAX_PUSH_SUBSCRIPTIONS,
      select: { id: true },
    });
    if (stale.length) {
      await prisma.staffPushSubscription.deleteMany({ where: { id: { in: stale.map((row) => row.id) } } });
    }

    res.json({ ok: true });
  })
);

staffPushRouter.post(
  "/unsubscribe",
  requireStaffAuth,
  validate(PushEndpointSchema),
  asyncHandler(async (req, res) => {
    const { endpoint } = req.body as z.infer<typeof PushEndpointSchema>;
    // Only the owner may remove their own subscription — don't let one staff
    // member delete another's by guessing/replaying an endpoint value.
    await prisma.staffPushSubscription
      .deleteMany({ where: { endpoint, staffId: req.staff!.staffId } })
      .catch(() => {});
    res.json({ ok: true });
  })
);

// status
staffPushRouter.get(
  "/me",
  requireStaffAuth,
  asyncHandler(async (req, res) => {
    const staffId = req.staff!.staffId;
    const count = await prisma.staffPushSubscription.count({ where: { staffId } });
    res.json({ ok: true, subscribed: count > 0, count });
  })
);

const TestSendSchema = z.object({
  title: z.string().max(60).optional(),
  body: z.string().max(200).optional(),
  url: z.string().max(200).optional(),
});

// Staff must be able to verify on their OWN phone that notifications really
// arrive — including in production. Safe by construction: it requires a valid
// staff session and only ever pushes to that same staff member's devices.
const testSendLimiter = rateLimit({
  windowMs: 60_000,
  max: 5,
  keyPrefix: "push-test",
  message: "Слишком часто. Подождите минуту и попробуйте снова.",
  // Per staff account — by address, all phones behind the site's proxy would
  // share five tests a minute.
  key: (req) => req.staff?.staffId ?? "",
});

const testSendHandler = asyncHandler(async (req, res) => {
  const staffId = req.staff!.staffId;

  const input = req.body as z.infer<typeof TestSendSchema>;
  const title = input.title ?? "LOFT№8 — проверка";
  const body =
    input.body ??
    `Уведомления работают. ${new Date().toLocaleTimeString("ru-RU", {
      hour: "2-digit",
      minute: "2-digit",
      timeZone: "Europe/Prague",
    })}`;
  const url = input.url ?? "/staff/summary";

  const { sent, failed, removed } = await pushToStaff(staffId, {
    title,
    body,
    url,
    tag: `push_test:${Date.now()}`,
    ts: Date.now(),
    kind: "CALL_CREATED",
    vibrate: [200, 100, 200],
  });

  res.json({ ok: true, sent, failed, removed });
});

staffPushRouter.post("/test-send", requireStaffAuth, testSendLimiter, validate(TestSendSchema), testSendHandler);
